// ==UserScript==
// @name         PoE2 Trade Bucket
// @namespace    poe2-trade-bucket
// @version      1.2
// @description  Keep many PoE2 trade searches in one bucket, run them all live with one button, and see every hit in one list. Optional auto-teleport per search. Works on phones.
// @match        https://pathofexile2.com/*
// @updateURL    https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-trade-bucket.user.js
// @downloadURL  https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-trade-bucket.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ---------- Constants ----------
    const VERSION = '1.2';
    const API = '/api/trade';
    const MAX_LIVE = 20;               // the trade site allows this many live searches at once
    const CONNECT_GAP_MS = 1500;       // pause between two connections, to stay clear of the site's limits
    const FETCH_GAP_MS = 400;          // same pause the site itself uses between item requests
    const FETCH_BATCH = 10;            // most item ids the site asks for in one request
    const MAX_FETCH_QUEUE = 40;        // more waiting requests than this: the oldest are dropped
    const REQUEST_TIMEOUT_MS = 15000;
    const MAX_RECONNECTS = 5;          // in a row, per search (same as the site)
    const STABLE_AFTER_MS = 60000;     // a connection this old resets the reconnect count
    const AUTO_MAX_AGE_MS = 15000;     // never auto-teleport to a hit older than this
    const MAX_TP_REQUESTS = 10;        // for one listing: "in demand" answers are confirmed up to this often
    const MAX_TP_ERRORS = 2;
    const TP_RETRY_MS = 250;
    const RATE_LIMIT_PAUSE_MS = 10000; // on HTTP 429 when the site does not say how long to wait
    const MAX_HITS = 200;
    const MAX_LOG_LINES = 1000;

    const K_STATE = 'ptb-state';
    const K_PAUSE = 'atp-pause-until'; // shared with poe2-auto-tp-sniper, so the two never fight over your character
    const COLORS = ['#e0a84a', '#5aa9e6', '#7bc86c', '#e06c75', '#b58ce0', '#4fc1b0', '#e58f4f', '#d977b0'];
    const CURRENCIES = ['exalted', 'divine', 'chaos'];

    // ---------- Small helpers ----------
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
    const onTradePage = () => /^(\/[a-z]{2})?\/trade(\/|$)/.test(location.pathname);

    // Builds an element. Text always goes in as text, never as HTML: names and mods come from other players.
    function el(tag, props, ...children) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (k === 'class') node.className = v;
            else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
            else if (k in node) node[k] = v;
            else node.setAttribute(k, v);
        }
        node.append(...children.filter(c => c !== null && c !== undefined));
        return node;
    }

    // ---------- Log ----------
    const lines = [];
    function log(event, data) {
        const line = `${new Date().toISOString()} ${event}` + (data ? ' ' + JSON.stringify(data) : '');
        lines.push(line);
        if (lines.length > MAX_LOG_LINES) lines.shift();
        console.log('[trade-bucket] ' + line);
    }

    // ---------- Saved state ----------
    const DEFAULT_SETTINGS = { tpPauseSec: 10, keepMin: 10, sound: true, vibrate: true, keepAwake: true, showMods: true };

    function loadState() {
        let saved = {};
        try { saved = JSON.parse(localStorage.getItem(K_STATE)) || {}; } catch (e) { /* start empty */ }
        return {
            searches: Array.isArray(saved.searches) ? saved.searches : [],
            settings: { ...DEFAULT_SETTINGS, ...saved.settings },
        };
    }
    let state = loadState();
    const save = () => localStorage.setItem(K_STATE, JSON.stringify(state));

    const pauseLeft = () => Math.max(0, (Number(localStorage.getItem(K_PAUSE)) || 0) - Date.now());
    const setPause = ms => localStorage.setItem(K_PAUSE, String(Date.now() + ms));

    // ---------- Searches ----------
    // https://pathofexile2.com/trade/search/poe2/<league>/<id>[/live]
    function parseSearchUrl(text) {
        let url;
        try { url = new URL(text, location.href); } catch (e) { return null; }
        if (url.hostname !== location.hostname) return null;
        const m = url.pathname.match(/\/trade\/search\/poe2\/([^/]+)\/([^/]+)(?:\/live)?\/?$/);
        return m ? { league: decodeURIComponent(m[1]), id: decodeURIComponent(m[2]) } : null;
    }

    const searchUrl = s => `/trade/search/poe2/${encodeURIComponent(s.league)}/${encodeURIComponent(s.id)}`;
    const keyOf = s => `${s.league}/${s.id}`;
    const searchByKey = key => state.searches.find(s => keyOf(s) === key);

    // Returns null when added, or the reason why not.
    function addSearch(text, name) {
        const parsed = parseSearchUrl(text);
        if (!parsed) return 'Not a PoE2 search link from pathofexile2.com';
        if (searchByKey(keyOf(parsed))) return 'Already in the bucket';
        const used = state.searches.map(s => s.color);
        const search = {
            ...parsed,
            name: name || `Search ${state.searches.length + 1}`,
            color: COLORS.find(c => !used.includes(c)) || COLORS[state.searches.length % COLORS.length],
            enabled: true, autoTp: false, maxPrice: null, maxCurrency: 'exalted',
        };
        state.searches.push(search);
        save();
        if (running) connectSearch(search);
        return null;
    }

    function removeSearch(search) {
        disconnectSearch(search);
        state.searches = state.searches.filter(s => s !== search);
        save();
    }

    // ---------- Requests ----------
    // Each kind of request has its own limits. The site sends them with every answer:
    // "hits:seconds:penalty" in X-Rate-Limit-<rule>, and the current count in ...-State.
    const blockedUntil = { fetch: 0, whisper: 0 };

    function readLimits(kind, res) {
        let wait = 0;
        for (const rule of (res.headers.get('X-Rate-Limit-Rules') || '').split(',').map(r => r.trim()).filter(Boolean)) {
            const limits = (res.headers.get(`X-Rate-Limit-${rule}`) || '').split(',');
            const states = (res.headers.get(`X-Rate-Limit-${rule}-State`) || '').split(',');
            limits.forEach((limit, i) => {
                const [max, period] = limit.split(':').map(Number);
                const [hits, , penalty] = (states[i] || '').split(':').map(Number);
                if (penalty > 0) wait = Math.max(wait, penalty * 1000);
                else if (hits >= max) wait = Math.max(wait, period * 1000);
            });
        }
        if (res.status === 429) {
            wait = Math.max(wait, (Number(res.headers.get('Retry-After')) || 0) * 1000 || RATE_LIMIT_PAUSE_MS);
        }
        if (wait) {
            blockedUntil[kind] = Date.now() + wait;
            log(`LIMIT reached for ${kind}`, { waitMs: wait, status: res.status });
        }
        return wait;
    }

    async function request(kind, path, options = {}) {
        const res = await fetch(API + path, {
            credentials: 'same-origin',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...options,
            headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', ...options.headers },
        });
        const waitMs = readLimits(kind, res);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            const error = new Error(body.error?.message || `HTTP ${res.status}`);
            Object.assign(error, { status: res.status, code: body.error?.code, waitMs });
            throw error;
        }
        return body;
    }

    // ---------- Live connections ----------
    let running = false;
    let releaseRunLock = null;
    let lastConnectAt = 0;
    let connecting = false;
    const connectQueue = [];
    const conns = new Map(); // search key -> { socket, status, note, tries, timer, openedAt, hits }

    function setStatus(key, status, note) {
        const c = conns.get(key);
        if (!c) return;
        c.status = status;
        c.note = note || '';
        refreshStatus();
    }

    // Only one tab may run the bucket. Two would double every connection and teleport.
    function takeRunLock() {
        if (!navigator.locks) return Promise.resolve(true);
        return new Promise(resolve => {
            navigator.locks.request('poe2-trade-bucket', { ifAvailable: true }, lock => {
                if (!lock) return resolve(false);
                return new Promise(release => {
                    releaseRunLock = release;
                    resolve(true);
                });
            }).catch(() => resolve(true));
        });
    }

    async function start() {
        if (running) return;
        const enabled = state.searches.filter(s => s.enabled);
        if (!enabled.length) return notice('Add a search and switch it on first.');
        if (enabled.length > MAX_LIVE) return notice(`The site allows ${MAX_LIVE} live searches at once. ${enabled.length} are switched on.`);
        running = true; // before the first wait, so a double tap cannot start twice
        prepareSound();
        if (!await takeRunLock()) {
            running = false;
            refreshStatus();
            return notice('The bucket is already running in another tab.');
        }
        if (!running) { // stopped while waiting for the lock
            if (releaseRunLock) releaseRunLock();
            releaseRunLock = null;
            return;
        }
        notice('');
        log('START', { version: VERSION, searches: enabled.length });
        keepAwake();
        loadSiteUi();
        enabled.forEach(connectSearch);
        refreshStatus();
    }

    function stop(reason) {
        if (!running) return;
        running = false;
        log('STOP', { reason: reason || 'button' });
        connectQueue.length = 0;
        fetchQueue.length = 0;
        for (const key of [...conns.keys()]) closeConn(key);
        if (releaseRunLock) releaseRunLock();
        releaseRunLock = null;
        if (wakeLock) wakeLock.release().catch(() => {});
        wakeLock = null;
        if (reason) notice(reason);
        refreshStatus();
    }

    function closeConn(key) {
        const c = conns.get(key);
        if (!c) return;
        conns.delete(key); // first, so the close event is not taken for a lost connection
        clearTimeout(c.timer);
        if (c.socket) c.socket.close();
    }

    function connectSearch(search) {
        const key = keyOf(search);
        if (!running || !search.enabled || conns.has(key)) return;
        if (conns.size >= MAX_LIVE) return notice(`The site allows ${MAX_LIVE} live searches at once.`);
        conns.set(key, { socket: null, status: 'waiting', note: '', tries: 0, timer: 0, openedAt: 0 });
        enqueueConnect(key);
    }

    function disconnectSearch(search) {
        const key = keyOf(search);
        closeConn(key);
        for (let i = fetchQueue.length - 1; i >= 0; i--) if (fetchQueue[i].key === key) fetchQueue.splice(i, 1);
        if (running && !conns.size) stop('No search left to run.');
        refreshStatus();
    }

    function enqueueConnect(key) {
        if (!connectQueue.includes(key)) connectQueue.push(key);
        setStatus(key, 'waiting');
        pumpConnect();
    }

    async function pumpConnect() {
        if (connecting) return;
        connecting = true;
        while (connectQueue.length) {
            await sleep(Math.max(0, lastConnectAt + CONNECT_GAP_MS - Date.now()));
            const key = connectQueue.shift();
            const c = conns.get(key);
            if (!running || !c || c.socket) continue;
            lastConnectAt = Date.now();
            openSocket(key, c);
        }
        connecting = false;
    }

    function openSocket(key, c) {
        const [league, id] = [searchByKey(key).league, searchByKey(key).id];
        const socket = new WebSocket(`wss://${location.host}${API}/live/poe2/${encodeURIComponent(league)}/${encodeURIComponent(id)}`);
        c.socket = socket;
        c.openedAt = 0;
        setStatus(key, 'connecting');
        socket.onmessage = e => {
            if (conns.get(key) !== c) return;
            let msg;
            try { msg = JSON.parse(e.data); } catch (err) { return; }
            if (msg.auth) {
                c.openedAt = Date.now();
                log('LIVE', { search: key });
                return setStatus(key, 'live');
            }
            if (msg.result && msg.result.length) enqueueFetch(key, msg.result);
        };
        socket.onclose = e => {
            if (conns.get(key) !== c || c.socket !== socket) return; // closed by us
            c.socket = null;
            onLost(key, c, e.code);
        };
    }

    function onLost(key, c, code) {
        log('LOST', { search: key, code, tries: c.tries });
        // 1013: the site says this account is rate limited. Reconnecting would only make it worse.
        if (code === 1013) return stop('Rate limited by the site. Everything was stopped, wait a while before you start again.');
        if (c.openedAt && Date.now() - c.openedAt > STABLE_AFTER_MS) c.tries = 0;
        if (c.tries >= MAX_RECONNECTS) {
            return setStatus(key, 'failed', c.openedAt ? 'connection lost' : 'cannot connect, are you logged in?');
        }
        const seconds = code === 1012 ? 30 : Math.min(10 + c.tries * 5, 60); // 1012: server restart
        c.tries++;
        setStatus(key, 'retry', `retry in ${seconds}s`);
        c.timer = setTimeout(() => enqueueConnect(key), seconds * 1000);
    }

    // Phones cut the connections of a page in the background. Come back at once when it is visible again.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden || !running) return;
        keepAwake();
        for (const [key, c] of conns) {
            if (c.status !== 'retry') continue;
            clearTimeout(c.timer);
            enqueueConnect(key);
        }
    });

    let wakeLock = null;
    async function keepAwake() {
        if (!state.settings.keepAwake || !navigator.wakeLock || (wakeLock && !wakeLock.released)) return;
        try {
            const lock = await navigator.wakeLock.request('screen');
            if (running) wakeLock = lock; else lock.release();
        } catch (e) { /* not allowed right now, for example in battery saver */ }
    }

    // ---------- Loading items ----------
    const fetchQueue = []; // { key, ids, at }
    let fetching = false;

    function enqueueFetch(key, result) {
        // The site sends either one token that stands for all new items, or a list of item ids.
        const all = typeof result === 'string' ? [result] : result;
        for (let i = 0; i < all.length; i += FETCH_BATCH) fetchQueue.push({ key, ids: all.slice(i, i + FETCH_BATCH), at: Date.now() });
        if (fetchQueue.length > MAX_FETCH_QUEUE) {
            const dropped = fetchQueue.splice(0, fetchQueue.length - MAX_FETCH_QUEUE);
            log('DROPPED old hits, too many at once', { requests: dropped.length });
        }
        pumpFetch();
    }

    const fetchPath = (search, ids) => `/fetch/${ids.join(',')}?query=${encodeURIComponent(search.id)}&realm=poe2`;

    async function pumpFetch() {
        if (fetching) return;
        fetching = true;
        while (fetchQueue.length) {
            const wait = blockedUntil.fetch - Date.now();
            if (wait > 0) { await sleep(wait); continue; }
            // Searches with auto-teleport go first.
            const job = fetchQueue.splice(Math.max(0, fetchQueue.findIndex(j => searchByKey(j.key)?.autoTp)), 1)[0];
            const search = searchByKey(job.key);
            if (!search) continue;
            try {
                const body = await request('fetch', fetchPath(search, job.ids));
                if (running && conns.has(job.key)) (body.result || []).forEach(r => r && !r.gone && onHit(job.key, r, job.at));
            } catch (e) {
                log('ITEMS request failed', { search: job.key, status: e.status, error: e.message });
                if (e.status === 429 && running) fetchQueue.unshift(job);
                if (e.status === 401 || e.status === 403) stop('The site refused the request. Are you still logged in?');
            }
            await sleep(FETCH_GAP_MS);
        }
        fetching = false;
    }

    // ---------- Hits ----------
    const hits = new Map(); // item id -> hit
    let unread = 0;

    const priceKey = l => (l?.price ? `${l.price.amount} ${l.price.currency}` : '');

    function onHit(key, result, at) {
        let hit = hits.get(result.id);
        const again = hit && priceKey(hit.listing) === priceKey(result.listing);
        if (!hit) {
            hit = { id: result.id, searches: new Set(), tp: '', autoTried: false };
            hits.set(hit.id, hit);
        } else if (!again) {
            hit.tp = '';
            hit.autoTried = false; // same item at a new price: a new chance
        }
        Object.assign(hit, { item: result.item, listing: result.listing, at, continueToken: null });
        hit.searches.add(key);
        autoTeleport(hit, key); // before drawing, to lose no time
        drawHit(hit);
        while (hits.size > MAX_HITS) removeHit(hits.values().next().value);
        if (!again) {
            unread++;
            alertUser();
        }
        refreshStatus();
    }

    function removeHit(hit) {
        hits.delete(hit.id);
        dropItemBox(hit);
        hit.card?.remove();
    }

    // ---------- Teleport ----------
    const tpQueue = []; // { hit, auto, key }
    let teleporting = false;
    let autoHold = false;

    function tokenExpired(token) {
        try {
            const exp = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp;
            return Boolean(exp) && exp * 1000 < Date.now();
        } catch (e) { return false; }
    }

    // Why this hit may not be teleported to automatically, or null.
    function autoBlockedBy(hit, key) {
        const s = searchByKey(key);
        if (!running || !s || !s.enabled || !s.autoTp) return 'auto-TP off';
        if (autoHold) return 'auto-TP on hold';
        if (!hit.listing.hideout_token) return 'no hideout travel';
        if (s.maxPrice) {
            const p = hit.listing.price;
            if (!p || p.currency !== s.maxCurrency || p.amount > s.maxPrice) return 'over the price limit';
        }
        if (pauseLeft()) return 'paused after a teleport';
        if (Date.now() - hit.at > AUTO_MAX_AGE_MS) return 'too old';
        return null;
    }

    function autoTeleport(hit, key) {
        if (hit.autoTried || !searchByKey(key)?.autoTp) return;
        const reason = autoBlockedBy(hit, key);
        if (reason) return log('AUTO-TP skipped', { id: hit.id, reason });
        hit.autoTried = true;
        tpQueue.push({ hit, key, auto: true });
        pumpTeleport();
    }

    function manualTeleport(hit) {
        if (hit.tp === 'busy') return;
        setTp(hit, 'busy');
        tpQueue.unshift({ hit, auto: false });
        pumpTeleport();
    }

    async function pumpTeleport() {
        if (teleporting) return;
        teleporting = true;
        while (tpQueue.length) {
            const job = tpQueue.shift();
            const reason = job.auto && autoBlockedBy(job.hit, job.key);
            if (reason) {
                log('AUTO-TP skipped', { id: job.hit.id, reason });
                continue;
            }
            const started = performance.now();
            const result = await teleport(job);
            log(`${job.auto ? 'AUTO' : 'MANUAL'} teleport: ${result}`, {
                id: job.hit.id, price: priceKey(job.hit.listing), ms: Math.round(performance.now() - started),
            });
        }
        teleporting = false;
    }

    async function teleport({ hit, auto, key }) {
        setTp(hit, 'busy');
        let errors = 0;
        for (let n = 0; n < MAX_TP_REQUESTS; n++) {
            if (auto && n && autoBlockedBy(hit, key)) return setTp(hit, '', 'stopped');
            const limited = blockedUntil.whisper - Date.now();
            if (limited > 0) {
                if (auto) setPause(limited);
                notice(`Travel is rate limited by the site for ${Math.ceil(limited / 1000)}s.`);
                return setTp(hit, hit.continueToken ? 'demand' : '', 'rate limited');
            }
            try {
                if (tokenExpired(hit.listing.hideout_token)) await refreshHit(hit);
                const answer = await request('whisper', '/whisper', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        token: hit.listing.hideout_token,
                        ...(hit.continueToken ? { continue: hit.continueToken } : {}),
                    }),
                });
                if (answer.success) {
                    hit.continueToken = null;
                    setPause(state.settings.tpPauseSec * 1000);
                    if (auto) notice(`Teleporting: ${itemName(hit.item)}`);
                    return setTp(hit, 'done', 'success');
                }
                hit.continueToken = answer.continue || null;
                if (!auto) return setTp(hit, 'demand', 'in demand'); // your second tap confirms, like on the site
            } catch (e) {
                if (e.code === 1 || e.gone) return setTp(hit, 'gone', 'item is gone');
                if (e.status === 429) {
                    setPause(e.waitMs);
                    return setTp(hit, '', 'rate limited');
                }
                // After a timeout the teleport may have worked, so it is not sent again. Other 4xx will not get better.
                const retry = auto && e.name !== 'TimeoutError' && !(e.status >= 400 && e.status < 500);
                if (!retry || ++errors > MAX_TP_ERRORS) {
                    notice(`Teleport failed: ${e.message}`);
                    return setTp(hit, '', `failed: ${e.message}`);
                }
                await sleep(TP_RETRY_MS);
            }
        }
        return setTp(hit, 'demand', 'still in demand');
    }

    // A listing's travel token runs out after a while. Loading the item again gives a new one.
    async function refreshHit(hit) {
        const search = [...hit.searches].map(searchByKey).find(Boolean);
        const wait = blockedUntil.fetch - Date.now();
        if (wait > 0) await sleep(wait);
        const body = search && await request('fetch', fetchPath(search, [hit.id]));
        const fresh = body && body.result && body.result[0];
        if (!fresh || fresh.gone || !fresh.listing.hideout_token) throw Object.assign(new Error('Item is gone'), { gone: true });
        const priceChanged = priceKey(fresh.listing) !== priceKey(hit.listing);
        Object.assign(hit, { item: fresh.item, listing: fresh.listing, continueToken: null });
        if (priceChanged) {
            drawHit(hit);
            throw new Error(`the price changed to ${priceKey(hit.listing) || 'none'}`);
        }
    }

    function setTp(hit, tp, result) {
        hit.tp = tp;
        refreshTpButton(hit);
        refreshStatus(); // shows a new pause at once
        return result;
    }

    // ---------- Sound ----------
    let audio = null;
    function prepareSound() { // browsers allow sound only after a tap, so this runs from the Start button
        try {
            audio = audio || new (window.AudioContext || window.webkitAudioContext)();
            audio.resume();
        } catch (e) { /* no sound */ }
    }

    let lastAlertAt = 0;
    function alertUser() {
        if (Date.now() - lastAlertAt < 500) return; // one alert for a batch
        lastAlertAt = Date.now();
        if (state.settings.vibrate && navigator.vibrate) navigator.vibrate(120);
        if (!state.settings.sound || !audio) return;
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.frequency.value = 880;
        gain.gain.setValueAtTime(0.15, audio.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
        osc.connect(gain).connect(audio.destination);
        osc.start();
        osc.stop(audio.currentTime + 0.25);
    }

    // ---------- Item text ----------
    // "[Physical|Physical Damage]" is shown by the site as "Physical Damage", "[Mana]" as "Mana".
    const plain = t => String(t ?? '').replace(/\[(?:[^\]|]*\|)?([^\]]*)\]/g, '$1');
    const itemName = item => plain([item.name, item.typeLine || item.baseType].filter(Boolean).join(' '));

    function propertyText(p) {
        const values = (p.values || []).map(v => v[0]);
        const name = plain(p.name);
        if (/\{\d\}/.test(name)) return name.replace(/\{(\d)\}/g, (_, i) => plain(values[i]));
        return values.length ? `${name}: ${plain(values.join(', '))}` : name;
    }

    const MOD_GROUPS = [
        ['utilityMods', ''], ['enchantMods', 'enchant'], ['runeMods', 'enchant'], ['implicitMods', 'implicit'],
        ['fracturedMods', 'fractured'], ['explicitMods', ''], ['mutatedMods', ''], ['craftedMods', 'enchant'],
        ['desecratedMods', 'desecrated'], ['pseudoMods', ''],
    ];

    // A mod is a text, an object with a description, or a list of those. Each can hold several lines.
    const modText = mod => (Array.isArray(mod) ? mod.map(modText).join('\n') : typeof mod === 'string' ? mod : mod?.description || '');

    // Plain list of the item's stats. Only shown when the site's own item box cannot be used.
    function modLines(item) {
        const out = [];
        for (const p of [...(item.properties || []), ...(item.grantedSkills || [])]) out.push(['prop', propertyText(p)]);
        for (const [field, cls] of MOD_GROUPS) {
            for (const mod of item[field] || []) for (const line of modText(mod).split('\n')) if (line.trim()) out.push([cls, plain(line)]);
        }
        return out;
    }

    // The numbers the site shows below the item box.
    const EXTRAS = [['dps', 'DPS'], ['pdps', 'Physical DPS'], ['edps', 'Elemental DPS'], ['ar', 'Armour'], ['ev', 'Evasion'], ['es', 'Energy Shield'], ['ward', 'Ward']];
    function extraTexts(item) {
        const ext = item.extended || {};
        const out = EXTRAS.filter(([k]) => ext[k]).map(([k, label]) => `${label}: ${ext[k]}`);
        if (ext.base_defence_percentile !== undefined) out.push(`Base Percentile: ${ext.base_defence_percentile}%`);
        return out;
    }

    // ---------- The site's own item box ----------
    // The trade page draws items with a Vue component called "ItemPopup". The same component is used here, so an
    // item looks exactly like in the site's results. File names change with every site update, so the component
    // and Vue's createApp are looked up by what they are, in the files the page has already loaded.
    let siteUi = null; // { ItemPopup, createApp, provides }
    let siteUiLoading = null;
    let siteUiTriedAt = 0;

    function loadSiteUi() {
        if (siteUi || siteUiLoading || Date.now() - siteUiTriedAt < 10000) return;
        siteUiTriedAt = Date.now();
        siteUiLoading = findSiteUi().then(found => {
            siteUi = found;
            log('ITEM BOX of the site is ready');
            [...hits.values()].forEach(drawHit);
        }).catch(e => log('ITEM BOX of the site not available, showing plain text', { error: e.message }))
            .finally(() => { siteUiLoading = null; });
    }

    async function findSiteUi() {
        const app = document.querySelector('#app')?.__vue_app__;
        if (!app) throw new Error('site app not found');
        const isPopup = v => v && typeof v === 'object' && v.__name === 'ItemPopup' && typeof v.setup === 'function';
        const isCreateApp = v => typeof v === 'function' && /\.createApp\(/.test(Function.prototype.toString.call(v));
        const seen = new Set();
        let ItemPopup, popupUrl, createApp;
        const scan = urls => Promise.all(urls.filter(u => !seen.has(u)).map(async url => {
            seen.add(url);
            const module = await import(url).catch(() => ({}));
            for (const v of Object.values(module)) {
                if (isPopup(v)) [ItemPopup, popupUrl] = [v, url];
                else if (isCreateApp(v)) createApp = v;
            }
        }));
        await scan([
            ...[...document.querySelectorAll('link[rel=modulepreload]')].map(l => l.href),
            ...performance.getEntriesByType('resource').map(r => r.name),
        ].filter(u => /^https:\/\/web\.poecdn\.com\/.*\.js$/.test(u)));
        if (!ItemPopup) throw new Error('item component not found');
        if (!createApp) { // it is one of the files the component itself uses
            const source = await (await fetch(popupUrl)).text();
            await scan([...source.matchAll(/from\s*"(\.[^"]+\.js)"/g)].map(m => new URL(m[1], popupUrl).href));
        }
        if (!createApp) throw new Error('createApp not found');
        return { ItemPopup, createApp, provides: app._context.provides };
    }

    // Returns the element with the item box, or null when it cannot be drawn.
    function makeItemBox(hit) {
        if (!siteUi) { loadSiteUi(); return null; }
        const box = el('div', { class: 'ptb-item', slot: `hit-${hit.id}` });
        let error = null;
        try {
            const app = siteUi.createApp(siteUi.ItemPopup, { model: { ...hit.item, itemLevel: hit.item.itemLevel ?? hit.item.ilvl } });
            Object.setPrototypeOf(app._context.provides, siteUi.provides); // language and other things the site hands down
            app.config.errorHandler = e => { error = error || e; };
            app.mount(box);
            hit.boxApp = app;
        } catch (e) { error = e; }
        if (!error && box.querySelector('.item-popup')) {
            hit.box = box;
            return box;
        }
        log('ITEM BOX failed for an item, showing plain text', { id: hit.id, error: String(error) });
        dropItemBox(hit);
        return null;
    }

    function dropItemBox(hit) {
        try { hit.boxApp?.unmount(); } catch (e) { /* already gone */ }
        hit.box?.remove();
        hit.boxApp = hit.box = null;
    }

    // ---------- Look ----------
    const CSS = `
        :host { all: initial; }
        * { box-sizing: border-box; color-scheme: dark; }
        .wrap { position: fixed; top: 0; left: 50%; transform: translateX(-50%); z-index: 2147483000; width: min(720px, 100vw);
                display: flex; flex-direction: column; align-items: center; pointer-events: none;
                color: #ddd4c4; font: 14px/1.4 system-ui, sans-serif; }
        .wrap > * { pointer-events: auto; }
        .panel { width: 100%; max-height: calc(100vh - 48px); max-height: calc(100dvh - 48px); display: flex; flex-direction: column;
                 padding-top: env(safe-area-inset-top); background: #12100e; border: 1px solid #5b4a2f; border-top: 0;
                 box-shadow: 0 6px 24px rgba(0,0,0,.7); }
        [hidden] { display: none !important; }
        .arrow { display: flex; align-items: center; gap: 8px; min-width: 76px; min-height: 28px; justify-content: center; padding: 2px 14px;
                 margin-top: -1px; background: #12100e; color: #e9cf9f; border: 1px solid #5b4a2f; border-top: 0; border-radius: 0 0 10px 10px;
                 font: inherit; cursor: pointer; }
        .closed .arrow { margin-top: env(safe-area-inset-top); }
        .chev { width: 9px; height: 9px; border: solid #e9cf9f; border-width: 0 2px 2px 0; transform: translateY(-2px) rotate(45deg); }
        .open .chev { transform: translateY(2px) rotate(225deg); }
        .dot { width: 9px; height: 9px; border-radius: 50%; background: #666; flex: none; }
        .dot.live { background: #6fbf5f; } .dot.waiting, .dot.connecting, .dot.retry { background: #e0a84a; } .dot.failed { background: #d9534f; }
        .count { font-weight: 700; }
        button { font: inherit; color: #ddd4c4; background: #2a241c; border: 1px solid #5b4a2f; border-radius: 6px; padding: 6px 12px; min-height: 36px; cursor: pointer; }
        button:disabled { opacity: .55; cursor: default; }
        button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible { outline: 2px solid #e9cf9f; outline-offset: 1px; }
        .bar { display: flex; gap: 8px; align-items: center; padding: 8px 10px; flex-wrap: wrap; }
        .go { font-weight: 700; background: #2f5a2a; border-color: #5f9a55; color: #fff; }
        .go.on { background: #6b2a26; border-color: #b0554f; }
        .hold.on { background: #7a4a12; border-color: #e0a84a; color: #fff; }
        .status { color: #a99f8f; flex: 1; min-width: 90px; }
        .notice { padding: 6px 10px; background: #33270f; color: #f0d59a; }
        .tabs { display: flex; border-bottom: 1px solid #3a3022; }
        .tabs button { flex: 1; background: none; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: #a99f8f; }
        .tabs button.on { color: #e9cf9f; border-bottom-color: #e9cf9f; }
        .view { overflow-y: auto; overscroll-behavior: contain; padding: 8px 10px; min-height: 120px; }
        .empty { color: #a99f8f; text-align: center; padding: 24px 8px; }
        .hit { display: grid; grid-template-columns: 48px minmax(0, 1fr); grid-template-areas: "icon side" "item item"; gap: 6px 10px;
               align-items: start; padding: 8px; margin-bottom: 6px; background: #1b1814; border-left: 4px solid var(--c); border-radius: 4px; }
        .hit .icon { grid-area: icon; width: 100%; max-height: 110px; object-fit: contain; }
        .hit .item { grid-area: item; min-width: 0; }
        .hit .side { grid-area: side; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 10px; }
        .extra { display: flex; flex-wrap: wrap; justify-content: center; gap: 0 14px; margin-top: 4px; font-size: 12px; color: #a99f8f; }
        @media (min-width: 640px) { /* same order as the site: picture, item, price */
            .hit { grid-template-columns: 64px minmax(0, 1fr) 150px; grid-template-areas: "icon item side"; }
            .hit .side { grid-template-columns: minmax(0, 1fr); }
            .tp { max-width: none !important; width: 100%; }
        }
        .name { font-weight: 600; overflow-wrap: anywhere; }
        .r1 { color: #8f8fff; } .r2 { color: #ffff77; } .r3 { color: #d9824a; }
        .price { font-weight: 700; color: #f0d59a; }
        .meta { color: #a99f8f; font-size: 12px; overflow-wrap: anywhere; }
        .tag { color: var(--c); font-weight: 600; margin-right: 6px; }
        .bad { color: #e06c5f; }
        .mods { font-size: 12px; color: #9a9aff; display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 0 12px; }
        .mods .prop { color: #a99f8f; } .mods .enchant { color: #b4b4ff; } .mods .fractured { color: #c9b27a; } .mods .desecrated { color: #a8c47a; }
        .tp { min-height: 44px; max-width: 130px; background: #3b2d14; border-color: #a97f35; color: #f3dca8; }
        .tp.done { background: #2f5a2a; opacity: 1; } .tp.demand { background: #7a4a12; color: #fff; }
        .add { display: flex; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
        .add input { flex: 1; min-width: 160px; }
        input[type=text], input[type=number], select { font: inherit; color: #ddd4c4; background: #0c0b09; border: 1px solid #4a3d28; border-radius: 6px; padding: 6px 8px; min-height: 36px; min-width: 0; }
        .search { background: #1b1814; border-left: 4px solid var(--c); border-radius: 4px; padding: 8px; margin-bottom: 8px; }
        .search.off { opacity: .6; }
        .line { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
        .line + .line { margin-top: 6px; }
        .view > .line { margin-bottom: 8px; }
        .line .nm { flex: 1; min-width: 110px; }
        .line input[type=number] { width: 84px; }
        input[type=color] { width: 36px; height: 36px; padding: 2px; background: none; border: 1px solid #4a3d28; border-radius: 6px; cursor: pointer; }
        label.sw { display: inline-flex; gap: 6px; align-items: center; min-height: 36px; cursor: pointer; }
        input[type=checkbox] { width: 20px; height: 20px; accent-color: #c9973f; margin: 0; }
        a { color: #e9cf9f; }
        .set { display: flex; justify-content: space-between; align-items: center; gap: 12px; min-height: 44px; border-bottom: 1px solid #2a241c; }
        .set input[type=number] { width: 84px; }
        .foot { display: flex; gap: 8px; align-items: center; padding-top: 10px; color: #a99f8f; }
        @media (pointer: coarse) {
            .arrow { min-height: 40px; min-width: 96px; }
            button, input[type=text], input[type=number], select, label.sw { min-height: 44px; }
            input[type=text], input[type=number], select { font-size: 16px; } /* smaller text makes iPhones zoom in */
            input[type=checkbox] { width: 24px; height: 24px; }
            input[type=color] { width: 44px; height: 44px; }
        }`;

    // ---------- Panel ----------
    const host = el('div', { id: 'ptb-host' });
    const root = host.attachShadow({ mode: 'open' });
    // The site has its own keyboard shortcuts. Typing in the panel must not trigger them.
    for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, e => e.stopPropagation());

    let open = false;
    let tab = 'hits';

    const ui = {
        arrowDot: el('span', { class: 'dot' }),
        arrowCount: el('span', { class: 'count' }),
        go: el('button', { type: 'button', class: 'go', onclick: () => (running ? stop() : start()) }),
        hold: el('button', { type: 'button', class: 'hold', onclick: toggleHold }),
        status: el('span', { class: 'status' }),
        notice: el('div', { class: 'notice', role: 'status', hidden: true }),
        tabs: el('div', { class: 'tabs' }),
        hits: el('div', { class: 'view' }),
        searches: el('div', { class: 'view' }),
        settings: el('div', { class: 'view' }),
        noHits: el('div', { class: 'empty' }, 'No hits yet. New listings from all searches show up here.'),
        list: el('div'),
    };
    ui.panel = el('div', { class: 'panel' },
        el('div', { class: 'bar' }, ui.go, ui.hold, ui.status), ui.notice, ui.tabs, ui.hits, ui.searches, ui.settings);
    ui.arrow = el('button', { type: 'button', class: 'arrow', onclick: () => setOpen(!open) },
        ui.arrowDot, el('span', { class: 'chev' }), ui.arrowCount);
    ui.wrap = el('div', { class: 'wrap' }, ui.panel, ui.arrow);
    ui.hits.append(
        el('div', { class: 'line' }, el('button', { type: 'button', onclick: () => { [...hits.values()].forEach(removeHit); refreshStatus(); } }, 'Clear list')),
        ui.noHits, ui.list);
    root.append(el('style', {}, CSS), ui.wrap);
    // Item boxes live outside the shadow root, in slots, so the site's own styles apply to them.
    host.append(el('style', {}, `
        #ptb-host .ptb-item { overflow-x: auto; font-family: FontinSmallCaps, Verdana, Arial, sans-serif; text-align: center; }
        #ptb-host .ptb-item .item-popup { width: 100%; max-width: none; min-width: 0; box-sizing: border-box; }`));

    const TABS = { hits: 'Hits', searches: 'Searches', settings: 'Settings' };
    const tabButtons = Object.fromEntries(Object.entries(TABS).map(([id, label]) =>
        [id, el('button', { type: 'button', onclick: () => setTab(id) }, label)]));
    ui.tabs.append(...Object.values(tabButtons));

    function setOpen(value) {
        open = value;
        ui.panel.hidden = !open;
        ui.wrap.className = `wrap ${open ? 'open' : 'closed'}`;
        ui.arrow.setAttribute('aria-expanded', String(open));
        ui.arrow.setAttribute('aria-label', open ? 'Close Trade Bucket' : 'Open Trade Bucket');
        refreshStatus();
    }

    function setTab(id) {
        tab = id;
        for (const t of Object.keys(TABS)) {
            ui[t].hidden = t !== id;
            tabButtons[t].classList.toggle('on', t === id);
        }
        refreshStatus();
    }

    function toggleHold() {
        autoHold = !autoHold;
        if (!autoHold) localStorage.removeItem(K_PAUSE); // also ends the pause after a teleport early
        log(autoHold ? 'AUTO-TP on hold' : 'AUTO-TP resumed');
        refreshStatus();
    }

    function notice(text) {
        ui.notice.textContent = text;
        ui.notice.hidden = !text;
    }

    const STATUS_TEXT = { live: 'live', connecting: 'connecting', waiting: 'waiting', retry: 'reconnecting', failed: 'failed' };
    const statusRefs = new Map(); // search key -> { dot, text }

    function refreshStatus() {
        if (open && tab === 'hits') unread = 0;
        const all = [...conns.values()];
        const live = all.filter(c => c.status === 'live').length;
        const overall = !running ? '' : live === all.length ? 'live' : all.every(c => c.status === 'failed') ? 'failed' : 'connecting';
        ui.arrowDot.className = `dot ${overall}`;
        ui.arrowCount.textContent = unread ? String(unread) : '';
        ui.arrowCount.hidden = !unread;
        ui.go.textContent = running ? 'Stop' : 'Start search';
        ui.go.classList.toggle('on', running);
        const anyAuto = state.searches.some(s => s.enabled && s.autoTp);
        ui.hold.hidden = !anyAuto;
        ui.hold.textContent = autoHold ? 'Resume auto-TP' : 'Hold auto-TP';
        ui.hold.classList.toggle('on', autoHold);
        const pause = anyAuto && !autoHold ? pauseLeft() : 0;
        ui.status.textContent = (running ? `${live} of ${all.length} live` : 'Stopped') + (pause ? `, auto-TP paused ${Math.ceil(pause / 1000)}s` : '');
        tabButtons.hits.textContent = hits.size ? `Hits (${hits.size})` : 'Hits';
        tabButtons.searches.textContent = `Searches (${state.searches.length})`;
        ui.noHits.hidden = hits.size > 0;
        for (const [key, ref] of statusRefs) {
            const c = conns.get(key);
            ref.dot.className = `dot ${c ? c.status : ''}`;
            ref.text.textContent = c ? c.note || STATUS_TEXT[c.status] : '';
        }
    }

    // ---------- Hits view ----------
    const ago = ms => (ms < 60000 ? `${Math.floor(ms / 1000)}s ago` : `${Math.floor(ms / 60000)}m ago`);

    function drawHit(hit) {
        const { item, listing } = hit;
        const from = [...hit.searches].map(searchByKey).filter(Boolean);
        const flags = [item.corrupted && 'Corrupted', item.identified === false && 'Unidentified'].filter(Boolean).join(', ');
        const sockets = item.sockets?.length;
        dropItemBox(hit);
        const box = state.settings.showMods ? makeItemBox(hit) : null;
        const extras = extraTexts(item);
        hit.age = el('span');
        hit.button = el('button', { type: 'button', class: 'tp', onclick: () => manualTeleport(hit) });
        const card = el('div', { class: 'hit' },
            item.icon ? el('img', { class: 'icon', src: item.icon, alt: '' }) : el('span', { class: 'icon' }),
            el('div', { class: 'item' },
                box ? el('slot', { name: box.slot }) : el('div', { class: `name r${item.frameType}` }, itemName(item)),
                !box && state.settings.showMods ? el('div', { class: 'mods' }, ...modLines(item).map(([c, t]) => el('div', { class: c }, t))) : null,
                extras.length && state.settings.showMods ? el('div', { class: 'extra' }, ...extras.map(t => el('span', {}, t))) : null),
            el('div', { class: 'side' },
                el('div', {},
                    el('div', { class: 'price' }, listing.price ? priceKey(listing) : 'No price'),
                    el('div', { class: 'meta' },
                        ...from.map(s => { const t = el('span', { class: 'tag' }, s.name); t.style.setProperty('--c', s.color); return t; }),
                        [!box && item.ilvl && `ilvl ${item.ilvl}`, sockets && `${sockets} socket${sockets > 1 ? 's' : ''}`, listing.account?.name].filter(Boolean).join(', '),
                        ' ', hit.age, !box && flags ? el('span', { class: 'bad' }, ` ${flags}`) : null)),
                hit.button));
        if (box) host.append(box);
        card.style.setProperty('--c', from[0]?.color || '#666');
        hit.card?.remove();
        hit.card = card;
        hits.delete(hit.id); // back in at the end, so the oldest is always first in the map
        hits.set(hit.id, hit);
        ui.list.prepend(card);
        refreshAge(hit);
        refreshTpButton(hit);
    }

    const refreshAge = hit => { hit.age.textContent = ago(Date.now() - hit.at); };

    function refreshTpButton(hit) {
        const b = hit.button;
        if (!b) return;
        const can = Boolean(hit.listing.hideout_token);
        b.textContent = !can ? 'No travel' : { busy: 'Travelling...', done: 'Teleporting!', demand: 'In demand. Go anyway?', gone: 'Gone' }[hit.tp] || 'Travel to Hideout';
        b.className = `tp ${hit.tp}`;
        b.disabled = !can || ['busy', 'done', 'gone'].includes(hit.tp);
    }

    // ---------- Searches view ----------
    function currentSearchName() {
        const picked = document.querySelector('.search-left .multiselect__single')?.textContent;
        return (picked || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    }

    function drawSearches() {
        statusRefs.clear();
        const link = el('input', { type: 'text', placeholder: 'Paste search links', 'aria-label': 'Search links', autocomplete: 'off' });
        const addLinks = () => {
            const links = link.value.split(/\s+/).filter(Boolean);
            if (!links.length) return notice('Paste a search link first.');
            const errors = links.map(l => addSearch(l)).filter(Boolean);
            notice(errors.length ? [...new Set(errors)].join('. ') : '');
            drawSearches();
        };
        const addCurrent = () => {
            const error = parseSearchUrl(location.href) ? addSearch(location.href, currentSearchName()) : 'Run a search on this page first, then add it.';
            notice(error || '');
            drawSearches();
        };
        link.addEventListener('keydown', e => { if (e.key === 'Enter') addLinks(); });
        ui.searches.replaceChildren(
            el('div', { class: 'add' }, el('button', { type: 'button', onclick: addCurrent }, 'Add current search'), link, el('button', { type: 'button', onclick: addLinks }, 'Add')),
            ...(state.searches.length ? state.searches.map(searchCard) : [el('div', { class: 'empty' }, 'The bucket is empty. Run a search on the site and tap "Add current search".')]));
        refreshStatus();
    }

    function searchCard(s) {
        const change = fields => { Object.assign(s, fields); save(); refreshStatus(); };
        const dot = el('span', { class: 'dot' });
        const text = el('span', { class: 'meta' });
        statusRefs.set(keyOf(s), { dot, text });
        const card = el('div', { class: `search ${s.enabled ? '' : 'off'}` },
            el('div', { class: 'line' },
                el('input', { type: 'checkbox', checked: s.enabled, 'aria-label': 'Use this search', onchange: e => {
                    change({ enabled: e.target.checked });
                    card.classList.toggle('off', !s.enabled);
                    if (s.enabled) connectSearch(s); else disconnectSearch(s);
                } }),
                el('input', { type: 'color', value: s.color, 'aria-label': 'Colour', onchange: e => { change({ color: e.target.value }); card.style.setProperty('--c', s.color); } }),
                el('input', { type: 'text', class: 'nm', value: s.name, 'aria-label': 'Name', onchange: e => change({ name: e.target.value.trim() || s.id }) }),
                el('button', { type: 'button', onclick: () => {
                    if (!confirm(`Remove "${s.name}" from the bucket?`)) return;
                    removeSearch(s);
                    drawSearches();
                } }, 'Remove')),
            el('div', { class: 'line' },
                el('label', { class: 'sw' }, el('input', { type: 'checkbox', checked: s.autoTp, onchange: e => change({ autoTp: e.target.checked }) }), 'Auto-TP'),
                el('label', { class: 'sw' }, 'up to',
                    el('input', { type: 'number', min: 0, step: 'any', inputMode: 'decimal', placeholder: 'any', value: s.maxPrice ?? '', onchange: e => {
                        const n = Number(e.target.value);
                        change({ maxPrice: n > 0 ? n : null });
                    } })),
                el('select', { 'aria-label': 'Currency of the price limit', onchange: e => change({ maxCurrency: e.target.value }) },
                    ...CURRENCIES.map(c => el('option', { value: c, selected: c === s.maxCurrency }, c)))),
            el('div', { class: 'line meta' }, dot, text, el('span', {}, s.league), el('a', { href: searchUrl(s), target: '_blank', rel: 'noopener' }, 'Open search')));
        card.style.setProperty('--c', s.color);
        return card;
    }

    // ---------- Settings view ----------
    function drawSettings() {
        const set = (key, value) => { state.settings[key] = value; save(); };
        const number = (key, label, min, max) => el('label', { class: 'set' }, label,
            el('input', { type: 'number', min, max, value: state.settings[key], onchange: e => {
                const n = Math.round(Number(e.target.value));
                set(key, clamp(Number.isFinite(n) ? n : DEFAULT_SETTINGS[key], min, max));
                e.target.value = state.settings[key];
            } }));
        const toggle = (key, label, after) => el('label', { class: 'set' }, label,
            el('input', { type: 'checkbox', checked: state.settings[key], onchange: e => { set(key, e.target.checked); if (after) after(); } }));
        const copy = el('button', { type: 'button', onclick: async () => {
            const text = [`PoE2 Trade Bucket v${VERSION} | ${navigator.userAgent}`, ...lines].join('\n');
            try {
                await navigator.clipboard.writeText(text);
                copy.textContent = 'Copied!';
            } catch (e) {
                console.log(text);
                copy.textContent = 'See console';
            }
            setTimeout(() => { copy.textContent = 'Copy log'; }, 1200);
        } }, 'Copy log');
        ui.settings.replaceChildren(
            number('tpPauseSec', 'Pause auto-TP after a teleport (seconds)', 0, 600),
            number('keepMin', 'Remove hits after (minutes)', 1, 240),
            toggle('sound', 'Sound on a new hit'),
            toggle('vibrate', 'Vibrate on a new hit (Android)'),
            toggle('keepAwake', 'Keep the screen on while searching'),
            toggle('showMods', 'Show the full item in the list', () => [...hits.values()].forEach(drawHit)),
            el('div', { class: 'foot' }, copy, `Version ${VERSION}`));
    }

    // ---------- Start-up ----------
    // Changes made in another tab show up here, unless this tab is the one searching.
    window.addEventListener('storage', e => {
        if (e.key !== K_STATE || running) return;
        state = loadState();
        drawSearches();
        drawSettings();
    });
    window.addEventListener('beforeunload', e => { if (running) e.preventDefault(); }); // leaving stops the search

    setInterval(() => {
        // The site changes pages without reloading, so the panel appears and disappears with the trade pages.
        const show = onTradePage() || running;
        if (show !== host.isConnected) { if (show) document.documentElement.append(host); else host.remove(); }
        if (!show) return;
        for (const hit of [...hits.values()]) {
            if (Date.now() - hit.at > state.settings.keepMin * 60000) removeHit(hit); else refreshAge(hit);
        }
        refreshStatus();
    }, 1000);

    drawSearches();
    drawSettings();
    setTab(state.searches.length ? 'hits' : 'searches');
    setOpen(false);
    if (onTradePage()) document.documentElement.append(host);
    log('LOADED', { version: VERSION });
})();
