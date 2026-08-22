/**
 * Every ChatGPT URL shape the exporter has to run on.
 *
 * Shared by the userscript build (`@match`) and the Chrome extension build
 * (`content_scripts[].matches`) so a new URL shape only has to be added once —
 * ChatGPT changes these often enough that two copies would drift.
 */
export const SITE_MATCHES = [
    'https://chat.openai.com/',
    // support https://chat.openai.com/?model={model}
    'https://chat.openai.com/?*',
    // support https://chat.openai.com/c/123456789
    'https://chat.openai.com/c/*',
    // support https://chat.openai.com/g/g-123456789
    'https://chat.openai.com/g/*',
    // support https://chat.openai.com/gpts/
    'https://chat.openai.com/gpts',
    'https://chat.openai.com/gpts/*',
    // support https://chat.openai.com/share/123456789
    'https://chat.openai.com/share/*',
    // support https://chat.openai.com/share/123456789/continue
    'https://chat.openai.com/share/*/continue',

    'https://chatgpt.com/',
    'https://chatgpt.com/?*',
    'https://chatgpt.com/c/*',
    'https://chatgpt.com/g/*',
    'https://chatgpt.com/gpts',
    'https://chatgpt.com/gpts/*',
    'https://chatgpt.com/share/*',
    'https://chatgpt.com/share/*/continue',
]

/**
 * Chrome match patterns do not support a query string, so `?*` entries are not
 * valid there. `https://chatgpt.com/` already covers them, since a match
 * pattern's path is compared without the query.
 */
export const EXTENSION_MATCHES = SITE_MATCHES.filter(m => !m.includes('?'))
