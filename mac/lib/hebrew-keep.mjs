// Keeps the Hebrew interface (option E) across Claude updates on macOS.
//
// After an update Claude relaunches itself at once, as the stock app, and runs for
// a few seconds until the watcher has patched it again. In that time claude.ai may
// receive the account's own language (the server does not accept "he" there) and
// write it over spa:locale. Upstream's "auto" switches to Hebrew only once per
// activation, so from then on the interface stayed in English although the patch
// was applied without an error.
//
// So the patched app remembers the language it was last used in. When it starts and
// finds another one, the change was made while the patch was not there, and Hebrew is
// put back. A language the user picks in the patched app is remembered like any
// other, so choosing English keeps working.
//
// keepHebrew runs in the preload, before the page's own scripts; localStorage is
// shared with the page. It is serialized with toString(): keep it self-contained and
// ASCII-only.

export function keepHebrew(win, cfg) {
    var LAST = 'claude-rtl-patch:mac-last-locale';
    var APPLIED = 'claude-rtl-patch:hebrew-ui-applied'; // upstream's, see src/hebrew-ui.js
    var id = cfg.mode + (cfg.mode === 'auto' ? '#' + cfg.applyId : '') + '|';
    var store = win.localStorage;

    function remember() {
        try {
            var now = store.getItem('spa:locale');
            if (now && store.getItem(LAST) !== id + now) store.setItem(LAST, id + now);
        } catch (_) {}
    }

    // A new activation of "auto": upstream's code, which runs next, switches to Hebrew
    // and saves the previous language for itself, so it must still see that one.
    var fresh = cfg.mode === 'auto' && store.getItem(APPLIED) !== cfg.applyId;
    if (!fresh) {
        var last = store.getItem(LAST);
        // Nothing remembered for this activation: it was made by a patcher without this
        // code. "auto" means Hebrew; in "menu" it is the user's choice to make.
        var known = last !== null && last.indexOf(id) === 0;
        var want = known ? last.slice(id.length) : (cfg.mode === 'auto' ? 'he' : null);
        if (want === 'he' && store.getItem('spa:locale') !== 'he') {
            store.setItem('spa:locale', 'he');
            store.setItem('spa:locale-source', 'user_choice');
        }
        remember();
    }
    // The page changes its language without an event that can be seen from here, and an
    // update may end the app without a pagehide.
    win.setInterval(remember, 2000);
    win.addEventListener('pagehide', remember);
}

/** The renderer code for these options; '' when the Hebrew interface is off. */
export function hebrewKeepCode(cfg) {
    if (cfg.hebrewUi !== 'auto' && cfg.hebrewUi !== 'menu') return '';
    const arg = JSON.stringify({ mode: cfg.hebrewUi, applyId: String(cfg.hebrewUiApplyId) });
    return `// --- CLAUDE RTL MAC: KEEP HEBREW START ---
;(function () {
    try {
        if (typeof window === 'undefined' || typeof require !== 'function') return;
        if (window.__claudeRtlKeepHebrew) return; // once per window
        window.__claudeRtlKeepHebrew = true;
        if (window.top !== window || location.hostname !== 'claude.ai') return;
        (${keepHebrew.toString()})(window, ${arg});
    } catch (e) { try { console.error('[Claude RTL keep Hebrew]', e); } catch (_) {} }
})();
// --- CLAUDE RTL MAC: KEEP HEBREW END ---`;
}
