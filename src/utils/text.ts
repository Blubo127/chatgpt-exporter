export function standardizeLineBreaks(text: string): string {
    return text
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
}

/**
 * `replace`/`replaceAll` reinterpret `$$`, `$&`, backtick-dollar and `$1` inside
 * a *string* replacement as substitution patterns. Conversation content
 * routinely contains all of them — `$$` opens display LaTeX, `$&` shows up in
 * shell and regex snippets — so a plain string replacement silently mangles the
 * output (`$$E=mc^2$$` collapses to `$E=mc^2$`, `$&` becomes the placeholder
 * itself). Passing a function opts out of substitution entirely.
 */
export function replaceLiteral(input: string, search: string, replacement: string): string {
    return input.replace(search, () => replacement)
}

export function replaceAllLiteral(input: string, search: string, replacement: string): string {
    return input.replaceAll(search, () => replacement)
}
