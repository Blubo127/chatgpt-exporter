import sanitize from 'sanitize-filename'
import { replaceLiteral } from './text'
import { dateStr, timestamp, unixTimestampToISOString } from './utils'

export function downloadFile(filename: string, type: string, content: string | Blob) {
    const blob = content instanceof Blob ? content : new Blob([content], { type })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
}

export function downloadUrl(filename: string, url: string) {
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
}

export function normalizeProjectName(projectName: string) {
    return projectName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
}

export interface PartInfo {
    part: number
    total: number
}

function partSuffix(partInfo?: PartInfo): string {
    if (!partInfo || partInfo.total <= 1) return ''
    const pad = (n: number) => String(n).padStart(2, '0')
    return `-part-${pad(partInfo.part)}-of-${pad(partInfo.total)}`
}

export function buildZipFileName(format: string, projectName?: string, partInfo?: PartInfo) {
    const suffix = partSuffix(partInfo)
    if (projectName) {
        return `chatgpt-export-${format}-project-${normalizeProjectName(projectName)}${suffix}.zip`
    }
    return `chatgpt-export-${format}${suffix}.zip`
}

export function buildJsonBatchFileName(projectName?: string, partInfo?: PartInfo) {
    const suffix = partSuffix(partInfo)
    if (projectName) {
        return `chatgpt-export-project-${normalizeProjectName(projectName)}${suffix}.json`
    }
    return `chatgpt-export${suffix}.json`
}

/**
 * Longest project folder name we will emit. Extraction paths are bounded at
 * ~255 chars on most filesystems and the conversation title still has to fit
 * after it.
 */
const MAX_FOLDER_LEN = 80

/**
 * Sanitize a project name for use as a folder inside an export archive.
 *
 * Deliberately NOT `normalizeProjectName`: that one collapses every run of
 * non-`[a-z0-9]` into `-`, which erases CJK entirely and turns a project named
 * 研究筆記 into an empty string. `sanitize-filename` preserves Unicode and only
 * strips what filesystems actually reject.
 */
export function sanitizeZipFolderName(name: string): string {
    const cleaned = sanitize(name)
        // sanitize() already drops these, but we are building a path by hand —
        // a stray separator would silently create a nested folder.
        .replace(/[/\\]/g, '-')
        .replace(/\s+/g, ' ')
        // Windows rejects trailing dots and spaces.
        .replace(/^[\s.]+|[\s.]+$/g, '')

    // Truncate by code point, not by UTF-16 unit: project names commonly carry
    // an emoji, and a plain slice can cut a surrogate pair in half and leave a
    // lone surrogate in the archive entry name.
    return Array.from(cleaned).slice(0, MAX_FOLDER_LEN).join('').trim()
}

/**
 * Resolve a stable folder name per project for the duration of one export.
 *
 * Keyed by project id so that two projects that happen to share a display name
 * (or sanitize down to the same one) do not get silently merged, and so the
 * same project lands in the same folder across every part-NN archive of a
 * multi-part export — hence an id-derived suffix rather than a running counter.
 */
export function createProjectFolderResolver(): (projectId?: string, projectName?: string) => string {
    const folderByProject = new Map<string, string>()
    const ownerByFolder = new Map<string, string>()

    return (projectId, projectName) => {
        // No project — the conversation belongs at the archive root.
        if (!projectId && !projectName) return ''

        const key = projectId ?? `name:${projectName}`
        const cached = folderByProject.get(key)
        if (cached != null) return cached

        let folder = sanitizeZipFolderName(projectName ?? '')
        if (!folder) folder = projectId ? `project-${projectId.slice(0, 8)}` : 'project'

        const owner = ownerByFolder.get(folder)
        if (owner != null && owner !== key) {
            folder = `${folder} (${(projectId ?? '').slice(0, 6) || String(ownerByFolder.size)})`
        }

        ownerByFolder.set(folder, key)
        folderByProject.set(key, folder)
        return folder
    }
}

/**
 * Reserve a unique path inside one archive.
 *
 * `taken` must be keyed on the folder-qualified path, not the bare file name:
 * `Research/Notes.md` and `Marketing/Notes.md` are different files, and keying
 * on `Notes.md` alone would wrongly rename the second one to `Notes (1).md`.
 */
export function reserveZipPath(taken: Map<string, number>, dir: string, fileName: string, ext: string): string {
    const path = dir ? `${dir}/${fileName}` : fileName
    const count = taken.get(path)
    if (count == null) {
        taken.set(path, 1)
        return path
    }
    taken.set(path, count + 1)
    return `${path.slice(0, -(ext.length + 1))} (${count}).${ext}`
}

export function getFileNameWithFormat(format: string, ext: string, {
    title = document.title,
    // chatId will be empty when exporting all conversations
    chatId = '',
    // convert to seconds for unixTimestampToISOString which expects a unix
    // timestamp (in seconds). using Date.now() directly would pass
    // milliseconds which results in an invalid far future date.
    createTime = Math.floor(Date.now() / 1000),
    updateTime = Math.floor(Date.now() / 1000),
} = {}) {
    const _title = sanitize(title).replace(/\s+/g, '_')
    const _createTime = unixTimestampToISOString(createTime)
    const _updateTime = unixTimestampToISOString(updateTime)

    // Titles are user text and survive sanitize() with their `$` intact, so the
    // substitution has to be literal — see replaceLiteral.
    const name = [
        ['{title}', _title],
        ['{date}', dateStr()],
        ['{timestamp}', timestamp()],
        ['{chat_id}', chatId],
        ['{create_time}', _createTime],
        ['{update_time}', _updateTime],
    ].reduce((acc, [token, replacement]) => replaceLiteral(acc, token, replacement), format)

    return `${name}.${ext}`
}
