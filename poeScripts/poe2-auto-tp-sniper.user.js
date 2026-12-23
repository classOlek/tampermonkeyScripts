// ==UserScript==
// @name         poe2-auto-tp-sniper
// @namespace    poe2-auto-tp-sniper
// @version      1.3
// @description  Adds an "Auto-teleport" checkbox to PoE2 trade live search: clicks "Travel to Hideout" on a new hit as soon as it appears, and confirms "In demand. Teleport anyway?"
// @match        https://pathofexile2.com/*
// @updateURL    https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-auto-tp-sniper.user.js
// @downloadURL  https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-auto-tp-sniper.user.js
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    // ---------- Settings ----------
    const PAUSE_AFTER_TELEPORT_MS = 10000; // after a successful teleport, ignore new hits this long so you can buy (0 = never pause)
    const MAX_CLICKS = 10;                 // safety cap on clicks for one listing
    const MAX_ERROR_RETRIES = 2;           // retries when the site answers with an error (not used for "in demand")
    const ERROR_RETRY_DELAY_MS = 250;
    const RATE_LIMIT_PAUSE_MS = 10000;     // used on HTTP 429 when the site does not say how long to wait
    const RESPONSE_TIMEOUT_MS = 10000;     // give up on a listing if its button stays stuck this long
    const MAX_LOG_LINES = 3000;

    const VERSION = '1.3';
    const K_ENABLED = 'atp-enabled';         // sessionStorage: per tab, survives reload
    const K_LOG = 'atp-log';                 // sessionStorage: per tab, survives reload
    const K_PAUSE = 'atp-pause-until';       // localStorage: shared, so two live tabs do not fight each other

    // ---------- Log ----------
    let lines = [];
    try { lines = JSON.parse(sessionStorage.getItem(K_LOG)) || []; } catch (e) { /* start empty */ }
    let saveTimer = null;

    function saveLog() {
        clearTimeout(saveTimer);
        saveTimer = null;
        try { sessionStorage.setItem(K_LOG, JSON.stringify(lines)); } catch (e) { /* storage full: console still has it */ }
    }

    function log(event, data) {
        const line = `${new Date().toISOString()} +${performance.now().toFixed(1)}ms ${event}` + (data ? ' ' + JSON.stringify(data) : '');
        lines.push(line);
        if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES);
        console.log('[auto-tp] ' + line);
        // Written later, so logging never delays a click.
        if (!saveTimer) saveTimer = setTimeout(saveLog, 500);
    }
    window.addEventListener('pagehide', saveLog);

    const since = t => +(performance.now() - t).toFixed(1);

    // ---------- State ----------
    let enabled = sessionStorage.getItem(K_ENABLED) === '1';
    let current = null;          // the listing being attempted
    let queue = [];              // other new listings, tried only if the current one fails
    const seenRows = new WeakSet();

    const isLive = () => /\/live\/?$/.test(location.pathname);
    const pauseLeft = () => Math.max(0, (Number(localStorage.getItem(K_PAUSE)) || 0) - Date.now());
    const setPause = ms => localStorage.setItem(K_PAUSE, String(Date.now() + ms));

    // ---------- Network observer ----------
    // Only watches the site's own requests, to log timings and answers. Nothing is changed.
    const origFetch = window.fetch;
    window.fetch = function (input) {
        const p = origFetch.apply(this, arguments);
        try {
            const path = new URL(typeof input === 'string' ? input : input.url || String(input), location.href).pathname;
            const kind = /\/api\/trade\/whisper$/.test(path) ? 'TRAVEL' : /\/api\/trade\/fetch\//.test(path) ? 'ITEMS' : null;
            if (kind && (kind === 'TRAVEL' || isLive())) watchResponse(kind, p);
        } catch (e) { /* never break the site's request */ }
        return p;
    };

    function watchResponse(kind, promise) {
        const start = performance.now();
        const attempt = kind === 'TRAVEL' ? current : null;
        log(`${kind} request sent`, attempt ? { id: attempt.id, click: attempt.clicks } : undefined);
        promise.then(res => {
            // Runs before the site handles the answer, so evaluate() can rely on these.
            if (attempt) {
                attempt.status = res.status;
                attempt.retryAfter = Number(res.headers.get('Retry-After')) || 0;
            }
            const info = { status: res.status, tookMs: since(start) };
            if (kind === 'ITEMS' && res.ok) return log('ITEMS response', info);
            for (const h of ['Retry-After', 'X-Rate-Limit-Account', 'X-Rate-Limit-Account-State', 'X-Rate-Limit-Ip', 'X-Rate-Limit-Ip-State']) {
                if (res.headers.get(h)) info[h] = res.headers.get(h);
            }
            return res.clone().text().then(text => {
                try {
                    const body = JSON.parse(text);
                    if (body.continue) body.continue = '<token>'; // do not put tokens in the log
                    info.body = body;
                } catch (e) { info.body = text.slice(0, 300); }
                log(`${kind} response`, info);
            });
        }).catch(e => log(`${kind} request failed`, { error: String(e), tookMs: since(start) }));
    }

    // ---------- Teleport ----------
    // How the site's button behaves (read from its code):
    //   enabled                     -> "Travel to Hideout"
    //   disabled                    -> request in progress
    //   disabled + class "active"   -> "Teleporting!" (done)
    //   enabled  + class "expired"  -> "In demand. Teleport anyway?" (needs another click)
    //   disabled + title            -> listing too old, "Item must be refreshed"
    //   enabled again, no "expired" -> the request failed
    function describe(row, btn) {
        const text = sel => row.querySelector(sel)?.textContent.replace(/\s+/g, ' ').trim() || '';
        return {
            id: row.dataset.id,
            item: text('.item-popup__header, .itemHeader').slice(0, 80),
            price: text('.price').slice(0, 60),
            seller: text('.profile-link a'),
            button: btn ? btn.textContent.trim() : null,
        };
    }

    function onNewRow(row) {
        if (seenRows.has(row)) return;
        seenRows.add(row);
        const foundAt = performance.now();
        const btn = row.querySelector('.direct-btn');
        // ".direct-btn" is also used for "Direct Whisper". Never message people automatically.
        if (!btn || !/hideout/i.test(btn.textContent)) {
            return log('SKIP no Travel to Hideout button', describe(row, btn));
        }
        const left = pauseLeft();
        if (left) return log('SKIP paused', { leftMs: left, ...describe(row, btn) });
        if (current) {
            queue.push(row);
            return log('QUEUED another listing is being tried', describe(row, btn));
        }
        begin(row, foundAt);
    }

    function begin(row, foundAt) {
        current = {
            row, id: row.dataset.id, foundAt, clicks: 0, clickedAt: 0, demand: 0, errors: 0,
            waiting: false, sawDisabled: false, retryPending: false, status: null, retryAfter: 0,
        };
        evaluate(); // clicks first, logs after
    }

    function click(btn, reason) {
        const a = current;
        a.clicks++;
        a.waiting = true;
        a.sawDisabled = false;
        a.status = null;
        a.retryAfter = 0;
        a.clickedAt = performance.now();
        const before = { text: btn.textContent.trim(), cls: btn.className };
        btn.click();
        log(`CLICK #${a.clicks} (${reason})`, {
            ...(a.clicks === 1 ? describe(a.row, btn) : { id: a.id }),
            msAfterFound: +(a.clickedAt - a.foundAt).toFixed(1), before, tabHidden: document.hidden,
        });
    }

    // Called on every page change while a listing is being tried, so it reacts in the
    // same moment the button changes. No timers or polling involved.
    function evaluate() {
        const a = current;
        if (!a || a.retryPending) return;
        if (!enabled) return finish('ABORTED checkbox turned off');
        if (!a.row.isConnected) return finish('FAILED listing disappeared from the page');
        if (a.row.classList.contains('gone')) return finish('FAILED item no longer available');
        const btn = a.row.querySelector('.direct-btn');
        if (!btn) return finish('FAILED button disappeared');

        if (btn.classList.contains('active')) return finish('SUCCESS teleporting', true);
        if (btn.disabled) {
            if (btn.title) return finish('FAILED listing token expired');
            if (a.waiting && !a.sawDisabled) {
                a.sawDisabled = true;
                log('BUTTON disabled, waiting for answer', { id: a.id, click: a.clicks, msAfterClick: since(a.clickedAt) });
            }
            return;
        }

        // Button is enabled.
        const inDemand = btn.classList.contains('expired');
        if (a.waiting) {
            if (!a.sawDisabled) return; // our click is not shown on the page yet
            a.waiting = false;
            const answer = { id: a.id, click: a.clicks, status: a.status, msAfterClick: since(a.clickedAt), text: btn.textContent.trim(), cls: btn.className };
            // A failed "Teleport anyway?" click keeps the "expired" class, so the HTTP status decides.
            if (!inDemand || (a.status !== null && a.status >= 400)) return onError(answer);
            if (a.clicks >= MAX_CLICKS) return finish(`FAILED still in demand after ${MAX_CLICKS} clicks`);
            a.demand++;
            click(btn, 'in demand, teleport anyway');
            return log('IN DEMAND answer that caused the click above', answer);
        }
        if (a.clicks >= MAX_CLICKS) return finish(`FAILED not teleported after ${MAX_CLICKS} clicks`);
        click(btn, inDemand ? 'in demand, teleport anyway' : a.errors ? 'retry after error' : 'new listing');
    }

    function onError(answer) {
        const a = current;
        a.errors++;
        log('ERROR answer, button became clickable again', { ...answer, errors: a.errors });
        if (a.status === 429) {
            const ms = a.retryAfter ? a.retryAfter * 1000 : RATE_LIMIT_PAUSE_MS;
            setPause(ms);
            queue = [];
            return finish(`FAILED rate limited, pausing ${ms}ms`);
        }
        if (a.errors > MAX_ERROR_RETRIES) return finish('FAILED too many errors');
        a.retryPending = true;
        setTimeout(() => {
            a.retryPending = false;
            if (current === a) evaluate();
        }, ERROR_RETRY_DELAY_MS);
    }

    function finish(result, success) {
        const a = current;
        current = null;
        if (success) {
            if (PAUSE_AFTER_TELEPORT_MS) setPause(PAUSE_AFTER_TELEPORT_MS);
            if (queue.length) log('DROPPED queued listings after success', { ids: queue.map(r => r.dataset.id) });
            queue = [];
        }
        log(result, { id: a.id, clicks: a.clicks, inDemandAnswers: a.demand, errors: a.errors, totalMs: since(a.foundAt) });
        refreshUi();
        if (!enabled) queue = [];
        const next = queue.shift();
        if (next) begin(next, performance.now());
    }

    // ---------- Watching the page ----------
    function onAdded(node) {
        if (node.nodeType !== 1) return;
        // The site only loads a hit when its place on the page is inside the window (not with
        // long filters open above it). Ask for it right away; the site ignores a duplicate click.
        const sets = node.matches('.resultset') ? [node] : node.querySelectorAll('.resultset');
        for (const set of sets) {
            const more = set.querySelector('.load-more-btn');
            if (!more) continue;
            const offScreen = more.getBoundingClientRect().top >= window.innerHeight;
            if (!more.disabled) more.click();
            log('HIT from live search', { offScreen, tabHidden: document.hidden });
        }
        if (node.matches('.row[data-id]')) {
            if (node.closest('.resultset')) onNewRow(node);
        } else {
            node.querySelectorAll('.resultset .row[data-id]').forEach(onNewRow);
        }
    }

    function onMutations(muts) {
        if (enabled && isLive()) {
            for (const m of muts) for (const n of m.addedNodes) onAdded(n);
        }
        if (current) evaluate();
        ensureUi();
    }

    // ---------- Checkbox ----------
    let ui = null;

    function buildUi() {
        const box = document.createElement('span');
        box.id = 'atp-box';
        box.style.cssText = 'position:relative;z-index:5;display:inline-block;flex-shrink:0;margin-left:10px;white-space:nowrap;vertical-align:middle;font-size:13px;color:#e9cf9f;';
        box.innerHTML = `
            <label style="display:inline;margin:0;cursor:pointer;font-weight:normal"><input type="checkbox" style="margin:0 4px 0 0;vertical-align:middle">Auto-teleport</label>
            <a href="#" style="margin-left:8px;font-size:11px;color:#999" title="Copy the Auto-teleport log of this tab">Copy log</a>
            <span style="margin-left:6px;font-size:11px;color:#e0a84a"></span>`;
        const cb = box.querySelector('input');
        const copy = box.querySelector('a');
        cb.checked = enabled;
        cb.addEventListener('change', () => {
            enabled = cb.checked;
            sessionStorage.setItem(K_ENABLED, enabled ? '1' : '0');
            if (enabled) localStorage.removeItem(K_PAUSE); // re-ticking also ends a pause early
            log(enabled ? 'ENABLED' : 'DISABLED', { version: VERSION });
            if (!enabled) evaluate();
            refreshUi();
        });
        copy.addEventListener('click', async e => {
            e.preventDefault();
            const text = [`poe2-auto-tp-sniper v${VERSION} | ${navigator.userAgent}`, ...lines].join('\n');
            try {
                await navigator.clipboard.writeText(text);
                copy.textContent = 'Copied!';
            } catch (err) {
                console.log(text);
                copy.textContent = 'See console';
            }
            setTimeout(() => (copy.textContent = 'Copy log'), 1200);
        });
        return { box, status: box.querySelector('span') };
    }

    function ensureUi() {
        const liveBtn = document.querySelector('.controls .livesearch-btn');
        if (!liveBtn) return;
        if (!ui) ui = buildUi();
        if (ui.box.parentElement !== liveBtn.parentElement) {
            // One row, so the checkbox sits beside the button instead of wrapping under it.
            liveBtn.parentElement.style.cssText += ';display:flex;align-items:center;flex-wrap:nowrap;';
            liveBtn.style.flexShrink = '0';
            liveBtn.parentElement.appendChild(ui.box);
        }
        // Only offered while live search is on, next to "Deactivate Live Search".
        const display = isLive() ? 'inline-block' : 'none';
        if (ui.box.style.display !== display) ui.box.style.display = display;
        refreshUi();
    }

    function refreshUi() {
        if (!ui) return;
        const left = pauseLeft();
        const text = enabled && left ? `paused ${Math.ceil(left / 1000)}s` : '';
        if (ui.status.textContent !== text) ui.status.textContent = text;
    }

    setInterval(() => {
        ensureUi();
        if (current && current.waiting && since(current.clickedAt) > RESPONSE_TIMEOUT_MS) {
            finish('FAILED no answer in time');
        }
    }, 1000);

    document.addEventListener('visibilitychange', () => {
        if (enabled) log('TAB ' + (document.hidden ? 'hidden' : 'visible'));
    });

    new MutationObserver(onMutations).observe(document, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'class', 'title'],
    });

    log('LOADED', { version: VERSION, enabled, live: isLive() });
})();
