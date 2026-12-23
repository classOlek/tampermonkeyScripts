// ==UserScript==
// @name         PoE2 Trade - Hide "-1 Level from Corruption"
// @namespace    poe2-trade-filters
// @version      3.5
// @description  Hides "-1 Level from Corruption" listings and shows a side panel of sellers (by listing count) with a Travel to Hideout button
// @match        https://pathofexile2.com/*
// @updateURL    https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-trade-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-trade-helper.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';
    console.log('[PoE2 trade helper] loaded v3.5');

    // ---------- Settings ----------
    // Use /-\d+ Level from Corruption/i to hide any negative level.
    const CORRUPTION_PATTERN = /-1 Level from Corruption/i;
    // Text the "Copy regex" button puts on the clipboard (paste in game with Ctrl+F, Ctrl+V).
    const COPY_TEXT = String.raw`"^sockets: . . . . . ?$" "^quality: \+2[0-3]%" "!from corr"`;

    const css = `
        #sp-panel { position: fixed; top: 80px; right: 10px; z-index: 9999; width: 290px;
                    max-height: calc(100vh - 100px); display: flex; flex-direction: column;
                    background: rgba(15,15,15,.96); border: 1px solid #555; border-radius: 6px;
                    color: #ddd; font: 12px/1.4 sans-serif; box-shadow: 0 2px 10px rgba(0,0,0,.6); }
        #sp-panel header { display: flex; justify-content: space-between; align-items: center;
                           padding: 6px 8px; background: #222; cursor: pointer; font-weight: bold;
                           border-radius: 6px 6px 0 0; user-select: none; }
        #sp-panel .sp-body { padding: 6px 8px; overflow-y: auto; }
        #sp-panel.sp-collapsed .sp-body { display: none; }
        #sp-panel label { display: block; margin-bottom: 4px; cursor: pointer; }
        #sp-panel .sp-summary { margin-bottom: 6px; color: #999; }
        #sp-panel .sp-seller { display: grid; grid-template-columns: 22px 1fr auto; gap: 6px;
                               align-items: center; padding: 3px 4px; border-radius: 3px; }
        #sp-panel .sp-seller:hover { background: #2a2a2a; }
        #sp-panel .sp-count { font-weight: bold; text-align: right; color: #e0a84a; }
        #sp-panel .sp-count.sp-one { color: #888; }
        #sp-panel .sp-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
        #sp-panel .sp-name:hover { text-decoration: underline; }
        #sp-panel .sp-price { color: #999; font-size: 11px; }
        #sp-panel .sp-seller .direct-btn { white-space: nowrap; }
        #sp-panel .sp-none { color: #777; font-size: 11px; }
        #sp-panel .sp-buttons { display: flex; gap: 4px; margin-bottom: 6px; }
        #sp-panel .sp-buttons .btn { flex: 1; }
        #sp-panel .sp-loadall.sp-active { background: #7a4a12; border-color: #e0a84a; color: #fff; }
    `;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    let hideCorruptOn = localStorage.getItem('sg-hide-corrupt') !== 'off';
    let lastSignature = '';

    // ---------- Load all ----------
    // Clicks the site's "Load More" button every time it is available, until it is gone.
    // Only for the page it was started on: changing the search/URL stops it.
    const LOAD_DELAY_MS = 1500;   // pause after each batch, to stay under the site's rate limit
    const MAX_FAILED_TRIES = 3;   // stop if clicking "Load More" adds nothing this many times in a row
    const loadAll = { active: false, url: '', lastClick: 0, rowsAtClick: 0, failed: 0, note: '' };

    const rowCount = () => document.querySelectorAll('.resultset > .row[data-id]').length;

    function stopLoadAll(note) {
        loadAll.active = false;
        loadAll.note = note || '';
        refreshLoadAllButton();
    }

    function refreshLoadAllButton() {
        const b = document.querySelector('#sp-panel .sp-loadall');
        if (!b) return;
        b.classList.toggle('sp-active', loadAll.active);
        b.textContent = loadAll.active
            ? `Stop loading (${rowCount()} loaded)`
            : 'Load all' + (loadAll.note ? ` - ${loadAll.note}` : '');
    }

    function loadAllTick() {
        if (!loadAll.active) return;
        if (location.href !== loadAll.url) return stopLoadAll();
        const btn = document.querySelector('.resultset .load-more-btn');
        if (!btn || btn.offsetParent === null) {
            // No more "Load More" button: everything is loaded (unless a request is still pending).
            if (Date.now() - loadAll.lastClick > LOAD_DELAY_MS) stopLoadAll('all loaded');
            return;
        }
        if (btn.disabled) return; // "Loading..."
        if (Date.now() - loadAll.lastClick < LOAD_DELAY_MS) return;
        if (loadAll.lastClick) {
            loadAll.failed = rowCount() > loadAll.rowsAtClick ? 0 : loadAll.failed + 1;
            if (loadAll.failed >= MAX_FAILED_TRIES) return stopLoadAll('stopped, nothing new');
        }
        loadAll.rowsAtClick = rowCount();
        loadAll.lastClick = Date.now();
        btn.click();
        refreshLoadAllButton();
    }
    setInterval(loadAllTick, 300);

    const sellerOf = row =>
        (row.querySelector('.info .profile-link a') || row.querySelector('.profile-link a'))
            ?.textContent.trim() || null;

    const priceOf = row => {
        const p = row.querySelector('.price');
        if (!p) return '';
        return p.textContent.replace(/\s+/g, ' ').replace(/Asking Price:\s*/i, '').replace(/Fee:.*$/i, '').trim();
    };

    // ---------- Corruption filter ----------
    function applyCorruptionFilter(rows) {
        rows.forEach(row => {
            if (row.dataset.sgCorrupt === undefined) {
                const props = row.querySelectorAll('.item-popup__property, .item-popup__content');
                if (!props.length) return; // not rendered yet
                row.dataset.sgCorrupt = [...props].some(p => CORRUPTION_PATTERN.test(p.textContent)) ? '1' : '0';
            }
            const want = hideCorruptOn && row.dataset.sgCorrupt === '1' ? 'none' : '';
            if (row.style.display !== want) row.style.display = want;
        });
    }

    // ---------- Panel ----------
    function buildPanel() {
        let panel = document.getElementById('sp-panel');
        if (panel) return panel;
        panel = document.createElement('div');
        panel.id = 'sp-panel';
        if (localStorage.getItem('sp-collapsed') === '1') panel.classList.add('sp-collapsed');
        panel.innerHTML = `
            <header><span class="sp-title">Sellers</span><span class="sp-toggle"></span></header>
            <div class="sp-body">
                <div class="sp-buttons">
                    <button type="button" class="btn btn-xs btn-default sp-loadall">Load all</button>
                    <button type="button" class="btn btn-xs btn-default sp-copy">Copy regex</button>
                </div>
                <label><input type="checkbox" class="sp-corrupt-cb"> Hide -1 corruption</label>
                <div class="sp-summary"></div>
                <div class="sp-list"></div>
            </div>`;
        const setToggle = () =>
            (panel.querySelector('.sp-toggle').textContent = panel.classList.contains('sp-collapsed') ? '[+]' : '[-]');
        setToggle();
        panel.querySelector('header').addEventListener('click', () => {
            panel.classList.toggle('sp-collapsed');
            localStorage.setItem('sp-collapsed', panel.classList.contains('sp-collapsed') ? '1' : '0');
            setToggle();
        });
        panel.querySelector('.sp-loadall').addEventListener('click', () => {
            if (loadAll.active) return stopLoadAll('stopped');
            Object.assign(loadAll, { active: true, url: location.href, lastClick: 0, rowsAtClick: 0, failed: 0, note: '' });
            refreshLoadAllButton();
            loadAllTick();
        });
        const copyBtn = panel.querySelector('.sp-copy');
        copyBtn.title = COPY_TEXT;
        copyBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(COPY_TEXT);
            } catch (e) {
                const ta = document.createElement('textarea');
                ta.value = COPY_TEXT;
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
            }
            copyBtn.textContent = 'Copied!';
            setTimeout(() => (copyBtn.textContent = 'Copy regex'), 1200);
        });
        const ccb = panel.querySelector('.sp-corrupt-cb');
        ccb.checked = hideCorruptOn;
        ccb.addEventListener('change', () => {
            hideCorruptOn = ccb.checked;
            localStorage.setItem('sg-hide-corrupt', hideCorruptOn ? 'on' : 'off');
            lastSignature = '';
            update();
        });
        document.body.appendChild(panel);
        return panel;
    }

    function highlight(list) {
        list[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        list.forEach(r => {
            r.style.outline = '2px solid #e0a84a';
            setTimeout(() => (r.style.outline = ''), 1500);
        });
    }

    // ---------- Main ----------
    function update() {
        const rs = document.querySelector('.resultset');
        const panel = document.getElementById('sp-panel');
        if (!rs) {
            if (panel && panel.style.display !== 'none') panel.style.display = 'none';
            lastSignature = '';
            if (loadAll.active) stopLoadAll();
            return;
        }

        const allRows = [...rs.querySelectorAll(':scope > .row[data-id]')];
        applyCorruptionFilter(allRows);
        const rows = allRows.filter(r => r.style.display !== 'none');
        const hiddenCount = allRows.length - rows.length;

        // Seller -> visible rows, in order of first appearance.
        const groups = new Map();
        rows.forEach(row => {
            const seller = sellerOf(row);
            if (!seller) return;
            if (!groups.has(seller)) groups.set(seller, []);
            groups.get(seller).push(row);
        });

        // First listing per seller whose Travel button is usable.
        const travelBtnOf = list =>
            list.map(r => r.querySelector('.direct-btn')).find(b => b && !b.disabled) ||
            list.map(r => r.querySelector('.direct-btn')).find(Boolean) || null;

        const signature = [...groups].map(([s, l]) => {
            const b = travelBtnOf(l);
            return s + ':' + l.map(r => r.dataset.id).join(',') + ':' + (b ? b.textContent.trim() + b.disabled + b.className : '-');
        }).join('|') + '|' + hiddenCount;
        if (signature === lastSignature && panel) return;
        lastSignature = signature;

        const p = buildPanel();
        p.style.display = '';
        refreshLoadAllButton();

        // Most listings first; ties keep the site's order.
        const sorted = [...groups].sort((a, b) => b[1].length - a[1].length);
        p.querySelector('.sp-title').textContent = `Sellers (${groups.size})`;
        p.querySelector('.sp-summary').textContent =
            `${rows.length} listings shown` + (hiddenCount ? ` (${hiddenCount} hidden)` : '') +
            '. Use "Load all" to include every result.';

        const listEl = p.querySelector('.sp-list');
        listEl.innerHTML = '';
        if (!sorted.length) {
            listEl.innerHTML = '<div class="sp-none">No listings.</div>';
            return;
        }
        sorted.forEach(([seller, list]) => {
            const item = document.createElement('div');
            item.className = 'sp-seller';

            const count = document.createElement('span');
            count.className = 'sp-count' + (list.length === 1 ? ' sp-one' : '');
            count.textContent = list.length;

            const nameWrap = document.createElement('div');
            nameWrap.style.minWidth = '0';
            const name = document.createElement('div');
            name.className = 'sp-name';
            name.textContent = seller;
            name.title = `${seller}: ${list.length} listing(s). Click to scroll to them.`;
            name.addEventListener('click', () => highlight(list));
            const price = document.createElement('div');
            price.className = 'sp-price';
            price.textContent = priceOf(list[0]);
            nameWrap.append(name, price);

            item.append(count, nameWrap);

            const orig = travelBtnOf(list);
            if (orig) {
                // Copy of the listing's own button; the click is passed to the original,
                // so the site handles it exactly as if you clicked it on the listing.
                const btn = orig.cloneNode(true);
                btn.title = `Travel to ${seller}'s hideout (${priceOf(orig.closest('.row'))})`;
                btn.addEventListener('click', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    orig.click();
                });
                item.append(btn);
            } else {
                const none = document.createElement('span');
                none.className = 'sp-none';
                none.textContent = 'no travel';
                item.append(none);
            }
            listEl.appendChild(item);
        });
    }

    let timer = null;
    new MutationObserver(muts => {
        // Ignore changes made inside our own panel.
        if (muts.every(m => m.target.closest && m.target.closest('#sp-panel'))) return;
        clearTimeout(timer);
        timer = setTimeout(update, 100);
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'class'] });

    update();
})();
