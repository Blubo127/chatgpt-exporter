/**
 * Pull `data:` URIs out of a rendered document into sibling files.
 *
 * `replaceImageAssets` inlines every image as base64 so a single exported file
 * is self-contained. That is the right call for a lone .md or .html, but inside
 * an archive it means a conversation with twenty images becomes an eight-megabyte
 * wall of base64 that no editor enjoys opening, that GitHub refuses to render
 * (`data:` URIs are blocked by its content policy), and that has to be held in
 * memory in full before the archive can be built.
 */

/** Base64 payloads are long; keep the pattern linear so it cannot backtrack. */
const DATA_URI = /data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})/gi

const EXTENSION_BY_MIME: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'image/bmp': 'bmp',
}

export interface InlineAsset {
    /** File name only; the caller decides which directory it lands in. */
    name: string
    base64: string
}

/**
 * Encode a path for use inside a Markdown link or an HTML `src`.
 *
 * `encodeURI` leaves `#` and `?` alone, but both terminate a path in a link —
 * a conversation titled "Q3?" would otherwise produce a broken reference.
 */
function encodeAssetPath(path: string): string {
    return encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F')
}

export function extractInlineAssets(content: string, assetDirName: string): { content: string; assets: InlineAsset[] } {
    const assets: InlineAsset[] = []
    const nameByPayload = new Map<string, string>()

    const rewritten = content.replace(DATA_URI, (_match, mime: string, payload: string) => {
        // The same image often appears more than once in a conversation; store it once.
        let name = nameByPayload.get(payload)
        if (!name) {
            const extension = EXTENSION_BY_MIME[mime.toLowerCase()] ?? 'bin'
            name = `img-${String(assets.length + 1).padStart(2, '0')}.${extension}`
            nameByPayload.set(payload, name)
            assets.push({ name, base64: payload })
        }
        return encodeAssetPath(`${assetDirName}/${name}`)
    })

    return { content: rewritten, assets }
}

/** `research/Chat.md` -> `research/Chat.assets`, kept beside the document it belongs to. */
export function assetDirForDocument(documentPath: string): { path: string; name: string } {
    const dot = documentPath.lastIndexOf('.')
    const stem = dot === -1 ? documentPath : documentPath.slice(0, dot)
    const path = `${stem}.assets`
    return { path, name: path.slice(path.lastIndexOf('/') + 1) }
}
