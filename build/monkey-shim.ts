/**
 * Stands in for `vite-plugin-monkey/dist/client` in the Chrome extension build,
 * where Tampermonkey's APIs do not exist.
 *
 * The extension injects its content script with `"world": "MAIN"`, so it runs in
 * the page's own realm rather than an isolated one. That is what makes
 * `unsafeWindow` simply `window` here: `page.ts` reads the page global
 * `__reactRouterContext` and `temporaryChat.ts` patches the page's `fetch`, and
 * neither is reachable from an isolated content script.
 *
 * The GM storage functions are deliberately left undefined. `ScriptStorage`
 * feature-detects them and falls back to `localStorage`, so settings persist —
 * just under the page's own origin rather than in Tampermonkey, which means the
 * extension and the userscript do not share settings.
 */
export const unsafeWindow = window

export const GM_getValue = undefined
export const GM_setValue = undefined
export const GM_deleteValue = undefined
