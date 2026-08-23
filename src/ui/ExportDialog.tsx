import * as Dialog from '@radix-ui/react-dialog'
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { useTranslation } from 'react-i18next'
import { archiveConversation, deleteConversation, fetchAllConversations, fetchConversation, fetchConversationsPage, fetchMergedConversations, fetchProjects, planMergedSources, probeApi, resetAssetFetchBreaker } from '../api'
import { DEFAULT_EXPORT_CONCURRENCY, EXPORT_OPERATION_BATCH, KEY_EXPORTED_UPDATE_TIMES, MUTATION_CONCURRENCY } from '../constants'
import { exportAllToHtml } from '../exporter/html'
import { exportAllToJson, exportAllToOfficialJson } from '../exporter/json'
import { exportAllToMarkdown } from '../exporter/markdown'
import { RequestQueue } from '../utils/queue'
import { ScriptStorage } from '../utils/storage'
import { sleep } from '../utils/utils'
import { CheckBox } from './CheckBox'
import { IconCross, IconLoading, IconUpload } from './Icons'
import { useSettingContext } from './SettingContext'
import type { ApiConversationItem, ApiConversationWithId, ApiProjectInfo, MergedWalkState } from '../api'
import type { FC } from '../type'
import type { ChangeEvent } from 'preact/compat'

/**
 * Module-level flag shared between ExportDialog (parent) and DialogContent (child).
 * Lets the parent gate ESC / outside-click dismissal without lifting state.
 */
const exportingRef = { current: false }

/**
 * What the project dropdown is currently scoped to.
 *
 * `SCOPE_ALL` really does mean everything — the main history plus every project,
 * merged. It used to be labelled "All conversations" while only ever fetching
 * `/conversations`, which on a Team account hides the majority of chats because
 * they live inside projects. `SCOPE_NO_PROJECT` is that old behaviour, kept
 * under the name it originally shipped with.
 */
type ConversationScope = string
const SCOPE_ALL = '__all__'
const SCOPE_NO_PROJECT = '__no_project__'

/**
 * In merged mode the limit applies per list rather than to the run as a whole:
 * a main history larger than the limit would otherwise consume a shared budget
 * before the first project was reached, which is the bug this scope exists to
 * fix. This multiplier is only a circuit breaker for pathological workspaces,
 * and "load more" resumes from wherever it stopped.
 */
const MERGED_GLOBAL_CAP_FACTOR = 5

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Normalise create_time / update_time to milliseconds regardless of whether
 * the API returned an ISO 8601 string (current) or a Unix-seconds number (legacy).
 */
function toMs(time: number | string | undefined): number {
    if (time == null) return 0
    if (typeof time === 'number') return time * 1000
    return new Date(time).getTime()
}

function chunkArray<T>(arr: T[], size: number): T[][] {
    const result: T[][] = []
    for (let i = 0; i < arr.length; i += size) {
        result.push(arr.slice(i, i + size))
    }
    return result
}

/** Compact date label — always includes year to avoid ambiguity */
function formatConvDate(time: number | string | undefined): string {
    if (!time) return '—'
    const ms = typeof time === 'number' ? time * 1000 : new Date(time).getTime()
    if (Number.isNaN(ms) || ms === 0) return '—'
    const d = new Date(ms)
    const diffDays = Math.floor((Date.now() - ms) / 86_400_000)
    if (diffDays === 0) return 'Today'
    if (diffDays === 1) return 'Yesterday'
    // Always show the year so "Jun 17" vs "Jun 17, 2025" confusion is impossible
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/** Read the persisted per-conversation last-exported update_time map (conversation id → ms). */
function getExportedUpdateTimes(): Record<string, number> {
    const stored = ScriptStorage.get<Record<string, number>>(KEY_EXPORTED_UPDATE_TIMES)
    if (stored && typeof stored === 'object') return stored
    return {}
}

/** Persist the last-exported update_time for conversations that were actually exported successfully. */
function markExported(conversations: { id: string; update_time?: number | string }[]): void {
    if (conversations.length === 0) return
    const map = getExportedUpdateTimes()
    for (const c of conversations) {
        const ms = toMs(c.update_time)
        if (ms > (map[c.id] ?? 0)) map[c.id] = ms
    }
    ScriptStorage.set(KEY_EXPORTED_UPDATE_TIMES, map)
}

/** Stamp a page of list items with the project they were fetched from. */
function annotateProject(items: ApiConversationItem[], projectId: string, projectName?: string): void {
    for (const item of items) {
        item.projectId = projectId
        item.projectName = projectName
    }
}

/** Text search supporting * and ? wildcards. Falls back to substring. */
function textSearch(title: string, query: string): boolean {
    const q = query.trim()
    if (!q) return true
    const lower = q.toLowerCase()
    if (!lower.includes('*') && !lower.includes('?')) {
        return title.toLowerCase().includes(lower)
    }
    const regexStr = lower
        .replace(/[\\\^$.|+()[\]{}]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')
    try {
        return new RegExp(regexStr).test(title.toLowerCase())
    }
    catch {
        return title.toLowerCase().includes(lower)
    }
}

// ---------------------------------------------------------------------------
// ProjectSelect component
// ---------------------------------------------------------------------------

interface ProjectSelectProps {
    projects: ApiProjectInfo[]
    selected: ConversationScope
    setSelected: (scope: ConversationScope) => void
    disabled: boolean
    loading: boolean
}

const ProjectSelect: FC<ProjectSelectProps> = ({ projects, selected, setSelected, disabled, loading }) => {
    const { t } = useTranslation()

    return (
        <div className="ProjectSelect flex items-center text-gray-600 dark:text-gray-300 justify-between mb-3">
            {t('Select Project')}
            <div className="flex items-center gap-2">
                {loading && <IconLoading className="w-3 h-3" />}
                <select
                    disabled={disabled}
                    className="Select"
                    value={selected}
                    onChange={e => setSelected(e.currentTarget.value)}
                >
                    <option value={SCOPE_ALL}>{t('All conversations')}</option>
                    <option value={SCOPE_NO_PROJECT}>{t('(no project)')}</option>
                    {projects.map(project => (
                        <option key={project.id} value={project.id}>{project.display.name}</option>
                    ))}
                </select>
            </div>
        </div>
    )
}

// ---------------------------------------------------------------------------
// ConversationSelect component
// ---------------------------------------------------------------------------

interface ConversationSelectProps {
    conversations: ApiConversationItem[]
    selected: ApiConversationItem[]
    setSelected: (selected: ApiConversationItem[]) => void
    disabled: boolean
    loading: boolean
    error: string
}

const ConversationSelect: FC<ConversationSelectProps> = ({
    conversations,
    selected,
    setSelected,
    disabled,
    loading,
    error,
}) => {
    const { t } = useTranslation()
    const [query, setQuery] = useState('')
    const lastClickedIndex = useRef<number>(-1)
    const [sortField, setSortField] = useState<'title' | 'create_time' | 'update_time'>('create_time')
    const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc')

    // ── Filtering ──

    const filtered = useMemo(() => {
        let result = conversations
        const q = query.trim()
        // Match the project too, so a merged list can be narrowed to one project
        if (q) result = result.filter(c => textSearch(c.title, q) || textSearch(c.projectName ?? '', q))
        const dir = sortDir === 'asc' ? 1 : -1
        return [...result].sort((a, b) => {
            if (sortField === 'title') {
                return dir * (a.title ?? '').localeCompare(b.title ?? '')
            }
            const aMs = toMs(sortField === 'update_time' ? a.update_time : a.create_time)
            const bMs = toMs(sortField === 'update_time' ? b.update_time : b.create_time)
            return dir * (aMs - bMs)
        })
    }, [conversations, query, sortField, sortDir])

    const allFilteredSelected = filtered.length > 0 && filtered.every(c => selected.some(x => x.id === c.id))

    const selectByExportStatus = useCallback((status: 'all' | 'not_exported' | 'updated') => {
        lastClickedIndex.current = -1
        const exportedMap = getExportedUpdateTimes()
        if (status === 'all') {
            setSelected(filtered)
        }
        else if (status === 'not_exported') {
            setSelected(filtered.filter(c => !(c.id in exportedMap)))
        }
        else {
            setSelected(filtered.filter(c => c.id in exportedMap && exportedMap[c.id] < toMs(c.update_time)))
        }
    }, [filtered, setSelected])

    return (
        <>
            {/* ── Search input ── */}
            <input
                type="search"
                className="SelectSearch"
                placeholder={t('Search')}
                value={query}
                disabled={disabled}
                onInput={(e) => {
                    const val = (e.currentTarget as HTMLInputElement).value
                    lastClickedIndex.current = -1
                    setQuery(val)
                }}
            />

            {/* ── Toolbar: select-all + status select + hint + counter ── */}
            <div className="SelectToolbar">
                <CheckBox
                    label={t('Select All')}
                    disabled={disabled}
                    checked={allFilteredSelected}
                    onCheckedChange={(checked) => {
                        lastClickedIndex.current = -1
                        setSelected(checked ? filtered : [])
                    }}
                />
                {/* min-w-0 lets the shrinkable items (hint first, then the loading
                    indicator) truncate instead of the whole row wrapping */}
                <div className="flex items-center gap-2 ml-auto min-w-0">
                    {loading && conversations.length > 0 && (
                        <span className="flex items-center gap-1 truncate min-w-0 text-sm text-gray-500 dark:text-gray-400">
                            <IconLoading className="w-3 h-3" />
                            {t('Loading')}... ({conversations.length})
                        </span>
                    )}
                    <select
                        className="Select shrink-0"
                        // Fixed width: only the placeholder is ever shown collapsed, and
                        // without it the control sizes itself to the longest option,
                        // which overflows the toolbar in verbose locales. The 2rem right
                        // padding keeps the placeholder off the dropdown chevron.
                        style={{ fontSize: '0.75rem', padding: '2px 2rem 2px 0.5rem', width: '8.5rem', textOverflow: 'ellipsis' }}
                        disabled={disabled || filtered.length === 0}
                        value=""
                        title="Select conversations by export status"
                        onChange={(e) => {
                            const val = e.currentTarget.value
                            if (val) selectByExportStatus(val as 'all' | 'not_exported' | 'updated')
                        }}
                    >
                        <option value="" disabled>{t('Select...')}</option>
                        <option value="all">{t('Select All')}</option>
                        <option value="not_exported">{t('Select Not Exported')}</option>
                        <option value="updated">{t('Select Updated')}</option>
                    </select>
                    {/* Highest shrink factor: the hint collapses before the
                        loading indicator starts truncating */}
                    <span className="truncate min-w-0 text-xs text-gray-400 dark:text-gray-500" style={{ flexShrink: 99 }}>
                        {t('Shift Select Hint')}
                    </span>
                    <span className="whitespace-nowrap shrink-0 text-sm font-medium tabular-nums text-gray-500 dark:text-gray-400">
                        {selected.length} / {filtered.length}
                    </span>
                </div>
            </div>

            {/* ── Column headers with sort controls ── */}
            <div className="SelectListHeader">
                <button
                    className={`SelectListHeaderCell SelectListHeaderCellTitle${sortField === 'title' ? ' SelectListHeaderCellActive' : ''}`}
                    onClick={() => {
                        if (sortField === 'title') {
                            setSortDir(d => d === 'asc' ? 'desc' : 'asc')
                        }
                        else {
                            setSortField('title')
                            setSortDir('asc')
                        }
                    }}
                >
                    Title {sortField === 'title' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </button>
                <button
                    className={`SelectListHeaderCell${sortField === 'create_time' ? ' SelectListHeaderCellActive' : ''}`}
                    onClick={() => {
                        if (sortField === 'create_time') {
                            setSortDir(d => d === 'asc' ? 'desc' : 'asc')
                        }
                        else {
                            setSortField('create_time')
                            setSortDir('desc')
                        }
                    }}
                >
                    Created {sortField === 'create_time' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </button>
                <button
                    className={`SelectListHeaderCell${sortField === 'update_time' ? ' SelectListHeaderCellActive' : ''}`}
                    onClick={() => {
                        if (sortField === 'update_time') {
                            setSortDir(d => d === 'asc' ? 'desc' : 'asc')
                        }
                        else {
                            setSortField('update_time')
                            setSortDir('desc')
                        }
                    }}
                >
                    Updated {sortField === 'update_time' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </button>
            </div>

            {/* ── Conversation list ── */}
            <ul className="SelectList">
                {loading && conversations.length === 0 && <li className="SelectItem">{t('Loading')}...</li>}
                {error && <li className="SelectItem">{t('Error')}: {error}</li>}
                {filtered.map((c, index) => {
                    const isSelected = selected.some(x => x.id === c.id)
                    return (
                        <li
                            className="SelectItem"
                            key={c.id}
                            onClickCapture={(e: MouseEvent) => {
                                if (disabled) return
                                if (e.shiftKey && lastClickedIndex.current !== -1) {
                                    e.preventDefault()
                                    const start = Math.min(lastClickedIndex.current, index)
                                    const end = Math.max(lastClickedIndex.current, index)
                                    const rangeItems = filtered.slice(start, end + 1)
                                    const newSelected = [...selected]
                                    for (const item of rangeItems) {
                                        if (!newSelected.some(x => x.id === item.id)) newSelected.push(item)
                                    }
                                    setSelected(newSelected)
                                    return
                                }
                                lastClickedIndex.current = index
                            }}
                        >
                            <CheckBox
                                label={c.title}
                                disabled={disabled}
                                checked={isSelected}
                                onCheckedChange={(checked) => {
                                    setSelected(checked ? [...selected, c] : selected.filter(x => x.id !== c.id))
                                }}
                            />
                            {c.is_starred && <span title="Starred" style={{ color: '#f59e0b', flexShrink: 0 }}>★</span>}
                            {c.projectName && (
                                <span className="SelectItemProject" title={c.projectName}>{c.projectName}</span>
                            )}
                            <span
                                className={`SelectItemMeta${sortField === 'create_time' ? ' SelectItemMetaActive' : ''}`}
                                title={`Created: ${c.create_time ?? '—'}`}
                            >
                                {formatConvDate(c.create_time)}
                            </span>
                            <span
                                className={`SelectItemMeta${sortField === 'update_time' ? ' SelectItemMetaActive' : ''}`}
                                title={`Updated: ${c.update_time ?? '—'}`}
                            >
                                {formatConvDate(c.update_time)}
                            </span>
                        </li>
                    )
                })}
                {!loading && !error && filtered.length === 0 && conversations.length > 0 && (
                    <li className="SelectItem text-gray-400 dark:text-gray-500">{t('No results')}</li>
                )}
            </ul>
        </>
    )
}

// ---------------------------------------------------------------------------
// DialogContent component
// ---------------------------------------------------------------------------

type ExportSource = 'API' | 'Local'

interface DialogContentProps {
    format: string
}

const DialogContent: FC<DialogContentProps> = ({ format }) => {
    const { t } = useTranslation()
    const { enableMeta, exportMetaList, exportAllLimit, exportConcurrency } = useSettingContext()
    const metaList = useMemo(() => enableMeta ? exportMetaList : [], [enableMeta, exportMetaList])

    const exportAllOptions = useMemo(() => [
        { label: 'Markdown', callback: exportAllToMarkdown },
        { label: 'HTML', callback: exportAllToHtml },
        { label: 'JSON', callback: exportAllToOfficialJson },
        { label: 'JSON (ZIP)', callback: exportAllToJson },
    ], [])

    const fileInputRef = useRef<HTMLInputElement>(null)
    const [exportSource, setExportSource] = useState<ExportSource>('API')
    const [apiConversations, setApiConversations] = useState<ApiConversationItem[]>([])
    const [localConversations, setLocalConversations] = useState<ApiConversationWithId[]>([])
    const conversations = exportSource === 'API' ? apiConversations : localConversations

    const [projects, setProjects] = useState<ApiProjectInfo[]>([])
    const [scope, setScope] = useState<ConversationScope>(SCOPE_ALL)
    // Starts true: projects are always fetched on mount, and the state update from
    // that effect is not visible to the load effect in the same commit. Seeding it
    // false made the first pass walk with an empty project array before correcting
    // itself — a wasted request against an endpoint we are trying not to hammer.
    const [projectsLoading, setProjectsLoading] = useState(true)
    const [projectsError, setProjectsError] = useState('')
    const selectedProject = projects.find(p => p.id === scope) ?? null

    const [loading, setLoading] = useState(false)
    const [error, setError] = useState('')
    /** Non-fatal: individual lists that failed while the rest of the merge succeeded */
    const [warnings, setWarnings] = useState<string[]>([])
    /** Why a bulk export stopped early, if it did */
    const [exportError, setExportError] = useState('')
    const [processing, setProcessing] = useState(false)

    const [selected, setSelected] = useState<ApiConversationItem[]>([])
    const [exportType, setExportType] = useState(exportAllOptions[0].label)
    // Deliberately not gated on `error`: an empty list already disables everything
    // via `selected.length`, whereas keeping `!!error` here meant one stale failure
    // left the dialog permanently unusable.
    const disabled = processing || selected.length === 0

    // "Load more" state
    const [hasMore, setHasMore] = useState(false)
    const [loadingMore, setLoadingMore] = useState(false)
    const [totalAvailable, setTotalAvailable] = useState<number | null>(null)

    // 100ms spacing rather than the old 200ms: with several workers in flight the
    // per-worker delay is no longer the throughput limiter, the concurrency cap is.
    // Constructed with the default rather than the live setting so the queue is
    // never rebuilt mid-batch; the effect below applies the real value on mount.
    const requestQueue = useMemo(() => new RequestQueue<ApiConversationWithId>(100, 1600, DEFAULT_EXPORT_CONCURRENCY), [])
    // Archive and delete mutate server state, so they stay on a fixed, tamer pool.
    const archiveQueue = useMemo(() => new RequestQueue<boolean>(200, 1600, MUTATION_CONCURRENCY), [])
    const deleteQueue = useMemo(() => new RequestQueue<boolean>(200, 1600, MUTATION_CONCURRENCY), [])

    // The queue outlives any single batch, so track the setting rather than
    // rebuilding it — changing the slider mid-export takes effect on the next batch.
    useEffect(() => {
        requestQueue.setConcurrency(exportConcurrency)
    }, [requestQueue, exportConcurrency])

    const [progress, setProgress] = useState({
        total: 0,
        completed: 0,
        currentName: '',
        currentStatus: '' as '' | 'processing' | 'retrying' | 'rate_limited',
        rateLimitWaitSecs: undefined as number | undefined,
        batchIndex: 0,
        totalBatches: 0,
    })

    const pendingBatchesRef = useRef<ApiConversationItem[][]>([])
    const batchIndexRef = useRef(0)
    const totalBatchesRef = useRef(0)
    /** Set to true when the user clicks Cancel — prevents the 'done' handler from starting the next batch */
    const cancelledRef = useRef(false)
    /** Incremented on each new fetch; callbacks check this to discard stale results after remount */
    const fetchGenRef = useRef(0)
    /** Where "load more" resumes for a single-list scope: numeric offset, or an opaque project cursor */
    const nextPositionRef = useRef<string | number>(0)
    /** Where "load more" resumes for the merged scope: one cursor per source */
    const mergedStateRef = useRef<MergedWalkState | null>(null)

    const onUpload = useCallback((e: ChangeEvent<HTMLInputElement>) => {
        const file = (e.target as HTMLInputElement)?.files?.[0]
        if (!file) return
        const fileReader = new FileReader()
        fileReader.onload = () => {
            // A file that is not JSON at all throws here, which previously
            // escaped as an unhandled rejection and left the dialog silent
            // instead of showing the "invalid format" message below.
            let data: unknown
            try {
                data = JSON.parse(fileReader.result as string)
            }
            catch {
                alert(t('Invalid File Format'))
                return
            }
            if (!Array.isArray(data)) {
                alert(t('Invalid File Format'))
                return
            }
            setSelected([])
            setExportSource('Local')
            setLocalConversations(data)
        }
        fileReader.onerror = () => alert(t('Invalid File Format'))
        fileReader.readAsText(file)
    }, [t])

    const startApiBatch = useCallback((chunk: ApiConversationItem[]) => {
        // Batch boundaries are the one place a stall is otherwise invisible: the
        // progress bar sits still and nothing is logged. Cheap, and it makes
        // "it froze after 100" answerable.
        // eslint-disable-next-line no-console
        console.log(`[Exporter] Fetching batch ${batchIndexRef.current + 1}/${totalBatchesRef.current} (${chunk.length} conversations)`)
        requestQueue.clear()
        chunk.forEach((item) => {
            requestQueue.add({
                name: item.title,
                request: async () => {
                    const conversation = await fetchConversation(item.id, exportType !== 'JSON')
                    // Only the list item knows which project a conversation was
                    // listed under, so carry it across for per-project grouping.
                    // Assigned rather than spread: an object literal would trip
                    // the excess property check.
                    conversation.projectId = item.projectId
                    conversation.projectName = item.projectName
                    return conversation
                },
            })
        })
        requestQueue.start()
    }, [requestQueue, exportType])

    useEffect(() => {
        const off = requestQueue.on('progress', (prog) => {
            setProcessing(true)
            setProgress({
                ...prog,
                rateLimitWaitSecs: prog.rateLimitWaitSecs,
                batchIndex: batchIndexRef.current,
                totalBatches: totalBatchesRef.current,
                completed: batchIndexRef.current * EXPORT_OPERATION_BATCH + prog.completed,
                // Every batch except the last is full, so sum the real sizes
                // instead of assuming totalBatches * 100
                total: pendingBatchesRef.current.reduce((n, batch) => n + batch.length, 0),
            })
        })
        return () => off()
    }, [requestQueue])

    useEffect(() => {
        const off = archiveQueue.on('progress', (prog) => {
            setProcessing(true)
            setProgress({ ...prog, rateLimitWaitSecs: prog.rateLimitWaitSecs, batchIndex: 0, totalBatches: 0 })
        })
        return () => off()
    }, [archiveQueue])

    useEffect(() => {
        const off = deleteQueue.on('progress', (prog) => {
            setProcessing(true)
            setProgress({ ...prog, rateLimitWaitSecs: prog.rateLimitWaitSecs, batchIndex: 0, totalBatches: 0 })
        })
        return () => off()
    }, [deleteQueue])

    useEffect(() => {
        const off = requestQueue.on('done', async (results) => {
            // If the user cancelled, just stop — don't download or start the next batch
            if (cancelledRef.current) {
                cancelledRef.current = false
                setProcessing(false)
                exportingRef.current = false
                return
            }
            const batchIdx = batchIndexRef.current
            const totalBatches = totalBatchesRef.current
            const partIndex = batchIdx + 1
            const callback = exportAllOptions.find(o => o.label === exportType)?.callback

            // mitt invokes this handler without awaiting it, so anything that
            // throws in here became an unhandled rejection: the next batch never
            // started, `processing` was never cleared, and the dialog simply sat
            // at 100/N with no indication of what went wrong.
            try {
                if (callback && results.length > 0) {
                    // Only a single-project scope names the archive after a project; in
                    // merged mode the per-project folders inside it carry that identity.
                    await callback(format, results, metaList, selectedProject?.display.name, partIndex, totalBatches)
                    // Only conversations that were actually exported successfully get recorded
                    markExported(results)
                }

                // eslint-disable-next-line no-console
                console.log(`[Exporter] Batch ${partIndex}/${totalBatches} written (${results.length} conversations)`)

                if (partIndex < totalBatches) {
                    await sleep(400)
                    batchIndexRef.current++
                    const nextChunk = pendingBatchesRef.current[batchIndexRef.current]
                    // A missing chunk would otherwise leave `processing` stuck on
                    // forever, which is the same silent hang by another route.
                    if (nextChunk) {
                        startApiBatch(nextChunk)
                        return
                    }
                }
                setProcessing(false)
            }
            catch (err) {
                console.error('[Exporter] Export batch failed:', err)
                setExportError(err instanceof Error ? err.message : String(err))
                setProcessing(false)
                exportingRef.current = false
            }
        })
        return () => off()
    }, [requestQueue, exportAllOptions, exportType, format, metaList, startApiBatch, selectedProject])

    useEffect(() => {
        const off = archiveQueue.on('done', () => {
            setProcessing(false)
            // stop() also emits 'done', so a cancelled run lands here with most of
            // the selection untouched — reporting success and dropping those rows
            // from the list would hide conversations that still exist.
            if (cancelledRef.current) {
                cancelledRef.current = false
                exportingRef.current = false
                return
            }
            setApiConversations(prev => prev.filter(c => !selected.some(s => s.id === c.id)))
            setSelected([])
            alert(t('Conversation Archived Message'))
        })
        return () => off()
    }, [archiveQueue, selected, t])

    useEffect(() => {
        const off = deleteQueue.on('done', () => {
            setProcessing(false)
            if (cancelledRef.current) {
                cancelledRef.current = false
                exportingRef.current = false
                return
            }
            setApiConversations(prev => prev.filter(c => !selected.some(s => s.id === c.id)))
            setSelected([])
            alert(t('Conversation Deleted Message'))
        })
        return () => off()
    }, [deleteQueue, selected, t])

    const cancelExport = useCallback(() => {
        cancelledRef.current = true
        requestQueue.stop()
        archiveQueue.stop()
        deleteQueue.stop()
    }, [requestQueue, archiveQueue, deleteQueue])

    const exportAllFromApi = useCallback(() => {
        if (disabled) return
        cancelledRef.current = false
        setExportError('')
        // A previous run may have given up on images; a new run gets a fresh try.
        resetAssetFetchBreaker()
        // Group by project before slicing so each project's conversations stay
        // contiguous and span as few part-NN archives as possible. Array.sort is
        // stable, so ties keep the order the user sees in the list.
        const ordered = [...selected].sort((a, b) => (a.projectName ?? '').localeCompare(b.projectName ?? ''))
        const chunks = chunkArray(ordered, EXPORT_OPERATION_BATCH)
        pendingBatchesRef.current = chunks
        batchIndexRef.current = 0
        totalBatchesRef.current = chunks.length
        setProcessing(true)
        setProgress({
            total: selected.length,
            completed: 0,
            currentName: '',
            currentStatus: 'processing',
            rateLimitWaitSecs: undefined,
            batchIndex: 0,
            totalBatches: chunks.length,
        })
        startApiBatch(chunks[0])
    }, [disabled, selected, startApiBatch])

    const exportAllFromLocal = useCallback(async () => {
        if (disabled) return
        const results = localConversations.filter(c => selected.some(s => s.id === c.id))
        const callback = exportAllOptions.find(o => o.label === exportType)?.callback
        if (!callback) return
        const chunks = chunkArray(results, EXPORT_OPERATION_BATCH)
        setProcessing(true)
        setExportError('')
        try {
            for (let i = 0; i < chunks.length; i++) {
                // No project name: this came from an uploaded conversations.json and has
                // nothing to do with whatever project the dropdown happens to be on.
                await callback(format, chunks[i], metaList, undefined, i + 1, chunks.length)
                markExported(chunks[i])
                if (i < chunks.length - 1) await sleep(400)
            }
        }
        catch (err) {
            // Same trap as the API path: without this the dialog stays "processing"
            // for good and never says why.
            console.error('[Exporter] Export batch failed:', err)
            setExportError(err instanceof Error ? err.message : String(err))
        }
        finally {
            setProcessing(false)
        }
    }, [disabled, selected, localConversations, exportAllOptions, exportType, format, metaList])

    const exportAll = useMemo(() => {
        return exportSource === 'API' ? exportAllFromApi : exportAllFromLocal
    }, [exportSource, exportAllFromApi, exportAllFromLocal])

    const deleteAll = useCallback(() => {
        if (disabled) return
        if (!confirm(t('Conversation Delete Alert'))) return
        cancelledRef.current = false
        deleteQueue.clear()
        selected.forEach(({ id, title }) => {
            deleteQueue.add({ name: title, request: () => deleteConversation(id) })
        })
        deleteQueue.start()
    }, [disabled, selected, deleteQueue, t])

    const archiveAll = useCallback(() => {
        if (disabled) return
        if (!confirm(t('Conversation Archive Alert'))) return
        cancelledRef.current = false
        archiveQueue.clear()
        selected.forEach(({ id, title }) => {
            archiveQueue.add({ name: title, request: () => archiveConversation(id) })
        })
        archiveQueue.start()
    }, [disabled, selected, archiveQueue, t])

    // Cancel any in-flight work when the dialog unmounts to avoid stale-state errors
    useEffect(() => {
        const genRef = fetchGenRef
        return () => {
            exportingRef.current = false
            genRef.current++
            requestQueue.clear()
            archiveQueue.clear()
            deleteQueue.clear()
        }
    }, [requestQueue, archiveQueue, deleteQueue])

    // Sync processing flag so ExportDialog can gate ESC / outside-click
    useEffect(() => {
        exportingRef.current = processing
    }, [processing])

    // Fetch projects on mount
    useEffect(() => {
        setProjectsLoading(true)
        setProjectsError('')
        fetchProjects()
            .then(setProjects)
            .catch((err) => {
                console.error('Error fetching projects:', err)
                // Swallowing this used to degrade the merged scope silently to
                // main-list-only, which looks exactly like the bug it fixes.
                setProjectsError(err instanceof Error ? err.message : String(err))
            })
            .finally(() => setProjectsLoading(false))
    }, [])

    /** Append only ids we do not already hold — merged sources can overlap. */
    const appendConversations = useCallback((batch: ApiConversationItem[]) => {
        setApiConversations((prev) => {
            const seen = new Set(prev.map(c => c.id))
            const novel = batch.filter(c => !seen.has(c.id))
            return novel.length > 0 ? [...prev, ...novel] : prev
        })
    }, [])

    // Auto-load conversations on dialog open (or when the scope changes)
    useEffect(() => {
        // Invalidates whatever generation is live, so a StrictMode double-invoke or
        // a fast dropdown toggle can never leave two walks running at once.
        const abort = () => {
            fetchGenRef.current++
        }

        // The merged scope needs the project list, which arrives asynchronously.
        // Wait it out rather than walking with an empty project array — but keep
        // the list in its loading state, or the dialog opens to a blank panel
        // with no indication that anything is happening.
        if (scope === SCOPE_ALL && projectsLoading) {
            setLoading(true)
            return abort
        }

        const gen = ++fetchGenRef.current
        const alive = () => gen === fetchGenRef.current
        setSelected([])
        setApiConversations([])
        setHasMore(false)
        setTotalAvailable(null)
        // Neither of these was ever reset, so a single failure stuck around forever
        setError('')
        setWarnings([])
        setLoading(true)
        nextPositionRef.current = 0
        mergedStateRef.current = null

        const run = async () => {
            if (scope === SCOPE_ALL) {
                const state = planMergedSources(projects)
                mergedStateRef.current = state
                const { hasMore } = await fetchMergedConversations(
                    state,
                    exportAllLimit,
                    exportAllLimit * MERGED_GLOBAL_CAP_FACTOR,
                    {
                        onBatch: (batch) => { if (alive()) appendConversations(batch) },
                        onSourceError: (source) => {
                            // Store the raw name and translate at render time, so `t`
                            // does not have to be a dependency of this effect — its
                            // identity changes on language switch and would restart
                            // the whole walk.
                            if (alive()) setWarnings(prev => [...prev, source.projectName ?? ''])
                        },
                        // Checked before every request, so switching scope stops the
                        // walk instead of leaving it firing requests nobody wants.
                        isCancelled: () => !alive(),
                    },
                )
                if (alive()) setHasMore(hasMore)
                return
            }

            const project = scope === SCOPE_NO_PROJECT ? null : scope
            // The merged walk stamps these itself; a single-project scope has to
            // do it here, or picking one project from the dropdown produces an
            // archive with no project folder in it.
            const projectName = projects.find(p => p.id === project)?.display.name
            await fetchAllConversations(
                project,
                exportAllLimit,
                (batch) => {
                    if (!alive()) return
                    if (project) annotateProject(batch, project, projectName)
                    appendConversations(batch)
                },
                (hasMore, nextPosition) => {
                    if (!alive()) return
                    setHasMore(hasMore)
                    nextPositionRef.current = nextPosition
                },
            )
        }

        run()
            .catch((err: Error) => {
                if (!alive()) return
                console.error('Error fetching conversations:', err)
                setError(err.message || 'Failed to load conversations')
            })
            .finally(() => { if (alive()) setLoading(false) })

        return abort
    }, [exportAllLimit, scope, projects, projectsLoading, appendConversations])

    const loadMore = useCallback(async () => {
        if (loadingMore) return
        setLoadingMore(true)
        // Same generation guard the load effect uses, so closing the dialog or
        // switching scope stops this walk instead of letting it run on unmounted.
        const gen = fetchGenRef.current
        const alive = () => gen === fetchGenRef.current
        try {
            const mergedState = mergedStateRef.current
            if (scope === SCOPE_ALL && mergedState) {
                // Resume the same per-source cursors; each unfinished list gets
                // another slice of budget.
                const { hasMore } = await fetchMergedConversations(
                    mergedState,
                    EXPORT_OPERATION_BATCH,
                    EXPORT_OPERATION_BATCH * MERGED_GLOBAL_CAP_FACTOR,
                    {
                        onBatch: (batch) => { if (alive()) appendConversations(batch) },
                        // Same reporting as the initial walk, or a project that only
                        // fails on the second page fails silently.
                        onSourceError: (source) => {
                            if (alive()) setWarnings(prev => [...prev, source.projectName ?? ''])
                        },
                        isCancelled: () => !alive(),
                    },
                )
                if (alive()) setHasMore(hasMore)
                return
            }

            // Project pages are addressed by an opaque cursor, so resume from the
            // position the previous fetch reported. Passing the item count worked
            // only for the main list and made projects re-serve their first page.
            const project = scope === SCOPE_NO_PROJECT ? null : scope
            const page = await fetchConversationsPage(project, nextPositionRef.current, EXPORT_OPERATION_BATCH)
            if (project) annotateProject(page.items, project, projects.find(p => p.id === project)?.display.name)
            // Belt and braces: pages can still overlap, and a duplicate id
            // collides on the list `key` and double-counts the export.
            const seen = new Set(apiConversations.map(c => c.id))
            const novel = page.items.filter(c => !seen.has(c.id))
            if (novel.length > 0) setApiConversations(prev => [...prev, ...novel])

            nextPositionRef.current = project
                ? (page.cursor ?? nextPositionRef.current)
                : apiConversations.length + page.items.length
            if (page.total !== null) setTotalAvailable(page.total)
            setHasMore(
                novel.length > 0
                && page.items.length >= EXPORT_OPERATION_BATCH
                && (page.total === null || apiConversations.length + page.items.length < page.total),
            )
        }
        catch (err) {
            console.error('loadMore error', err)
        }
        finally {
            setLoadingMore(false)
        }
    }, [loadingMore, apiConversations, scope, projects, appendConversations])

    const totalBatches = Math.ceil(selected.length / EXPORT_OPERATION_BATCH) || 1

    // ── API health probe ──────────────────────────────────────────────────────
    type ProbeStatus = null | 'testing' | 'ok' | 'rate_limited' | 'error'
    const [probeStatus, setProbeStatus] = useState<ProbeStatus>(null)
    const [probeRetryAfterSecs, setProbeRetryAfterSecs] = useState<number | undefined>()
    const [probeHeaders, setProbeHeaders] = useState<Record<string, string>>({})

    const runProbe = useCallback(async () => {
        setProbeStatus('testing')
        try {
            const result = await probeApi()
            setProbeHeaders(result.rateLimitHeaders)
            if (result.ok) {
                setProbeStatus('ok')
            }
            else {
                setProbeStatus('rate_limited')
                setProbeRetryAfterSecs(result.retryAfterMs != null ? Math.round(result.retryAfterMs / 1000) : undefined)
            }
        }
        catch {
            setProbeStatus('error')
        }
    }, [])

    const probeLabel = probeStatus === 'testing'
        ? '⏳ Testing…'
        : probeStatus === 'ok'
            ? '✅ API ready'
            : probeStatus === 'rate_limited'
                ? `🚫 Rate limited${probeRetryAfterSecs != null ? ` · wait ${probeRetryAfterSecs}s` : ''}`
                : probeStatus === 'error'
                    ? '⚠️ Error'
                    : null

    return (
        <>
            <Dialog.Title className="DialogTitle">{t('Export Dialog Title')}</Dialog.Title>
            <div className="flex items-center text-gray-600 dark:text-gray-300 flex justify-between border-b-[1px] pb-3 mb-3 dark:border-gray-700">
                {t('Export from official export file')} (conversations.json)&nbsp;
                <div className="flex items-center gap-2">
                    {exportSource === 'API' && (
                        <button
                            className="Button neutral"
                            style={{ fontSize: '0.72rem', padding: '2px 8px', whiteSpace: 'nowrap' }}
                            disabled={probeStatus === 'testing' || processing}
                            title={Object.keys(probeHeaders).length > 0
                                ? `Rate-limit headers: ${JSON.stringify(probeHeaders)}`
                                : 'Check if the API is currently rate-limiting requests'}
                            onClick={runProbe}
                        >
                            {probeLabel ?? 'Test API'}
                        </button>
                    )}
                    {exportSource === 'API' && (
                        <button className="btn relative btn-neutral" onClick={() => fileInputRef.current?.click()}>
                            <IconUpload className="w-4 h-4" />
                        </button>
                    )}
                </div>
            </div>
            <input
                type="file"
                accept="application/json"
                className="hidden"
                ref={fileInputRef}
                onChange={onUpload}
            />
            {exportSource === 'API' && (
                <ProjectSelect
                    projects={projects}
                    selected={scope}
                    setSelected={setScope}
                    disabled={processing}
                    loading={projectsLoading}
                />
            )}
            {exportError && (
                <div className="ListWarning ListError" role="alert">
                    {t('Export failed', { reason: exportError })}
                </div>
            )}
            {/* Non-blocking: the rest of the merge succeeded, so the dialog stays usable */}
            {exportSource === 'API' && (projectsError || warnings.length > 0) && (
                <div className="ListWarning" role="status">
                    {projectsError
                        ? t('Failed to load project list')
                        : t('Some lists failed to load', {
                            names: warnings.map(name => name || t('(no project)')).join(', '),
                        })}
                </div>
            )}
            <ConversationSelect
                conversations={conversations}
                selected={selected}
                setSelected={setSelected}
                disabled={processing}
                loading={loading}
                error={error}
            />

            {/* Load-more button */}
            {exportSource === 'API' && !loading && !processing && hasMore && (
                <div className="flex items-center justify-center mt-2 mb-1 gap-2">
                    <button
                        className="Button neutral"
                        style={{ fontSize: '0.8rem', padding: '4px 14px' }}
                        disabled={loadingMore}
                        onClick={loadMore}
                    >
                        {loadingMore
                            ? `${t('Loading')}...`
                            : totalAvailable !== null
                                ? t('Load more conversations remaining', { n: EXPORT_OPERATION_BATCH, remaining: totalAvailable - apiConversations.length })
                                : t('Load more conversations', { n: EXPORT_OPERATION_BATCH })}
                    </button>
                    {totalAvailable !== null && !loadingMore && (
                        <span className="text-xs text-gray-400 dark:text-gray-500 tabular-nums">
                            {apiConversations.length} / {totalAvailable}
                        </span>
                    )}
                </div>
            )}

            <div className="ActionBar flex flex-wrap mt-3 items-center gap-2">
                <select
                    className="Select shrink-0"
                    disabled={processing}
                    value={exportType}
                    onChange={e => setExportType(e.currentTarget.value)}
                >
                    {exportAllOptions.map(({ label }) => (
                        <option key={t(label)} value={label}>{label}</option>
                    ))}
                </select>
                <div className="flex flex-grow"></div>
                <button className="Button red" disabled={disabled || exportSource === 'Local'} onClick={archiveAll}>
                    {t('Archive')}
                </button>
                <button className="Button red" disabled={disabled || exportSource === 'Local'} onClick={deleteAll}>
                    {t('Delete')}
                </button>
                <button className="Button green" disabled={disabled} onClick={exportAll}>
                    {t('Export')}
                </button>
            </div>
            {totalBatches > 1 && !processing && (
                <p className="mt-1.5 text-xs text-right text-gray-400 dark:text-gray-500">
                    {`${totalBatches} downloads \u00B7 100 conversations each`}
                </p>
            )}
            {processing && (
                <>
                    <div className="mt-2 mb-1 justify-between flex items-center gap-2">
                        <span className="truncate text-sm text-gray-600 dark:text-gray-300">
                            {progress.currentStatus === 'rate_limited'
                                ? `⏳ Rate limited — waiting ${progress.rateLimitWaitSecs ?? '…'}s`
                                : progress.currentName}
                        </span>
                        <span className="shrink-0 tabular-nums text-sm text-gray-500 dark:text-gray-400">
                            {/* i18next interpolates {{current}}/{{total}} itself and blanks out any
                                variable it was not given, so these have to be passed to t():
                                post-hoc .replace() on the result only ever saw "Batch /". */}
                            {progress.totalBatches > 1
                                ? `${t('Batch progress', { current: progress.batchIndex + 1, total: progress.totalBatches })} \u00B7 ${progress.completed}/${progress.total}`
                                : `${progress.completed}/${progress.total}`}
                        </span>
                        <button
                            className="Button red"
                            style={{ fontSize: '0.75rem', padding: '3px 10px', height: 'auto' }}
                            title="Stop the export — any batches already downloaded are kept"
                            onClick={cancelExport}
                        >
                            {t('Cancel')}
                        </button>
                    </div>
                    <div className="w-full bg-gray-200 rounded-full h-2.5 mb-4 dark:bg-gray-700">
                        <div
                            className={`h-2.5 rounded-full ${progress.currentStatus === 'rate_limited' ? 'bg-amber-500' : 'bg-blue-600'}`}
                            style={{ width: `${progress.total > 0 ? (progress.completed / progress.total) * 100 : 0}%` }}
                        />
                    </div>
                </>
            )}
            {processing
                ? (
                    <button
                        className="IconButton CloseButton"
                        aria-label="Export in progress"
                        title="Click Cancel to stop the export"
                        style={{ cursor: 'not-allowed', opacity: 0.25 }}
                    >
                        <IconCross />
                    </button>
                    )
                : (
                    <Dialog.Close asChild>
                        <button className="IconButton CloseButton" aria-label="Close">
                            <IconCross />
                        </button>
                    </Dialog.Close>
                    )}
        </>
    )
}

// ---------------------------------------------------------------------------
// ExportDialog (root)
// ---------------------------------------------------------------------------

interface ExportDialogProps {
    format: string
    open: boolean
    onOpenChange: (value: boolean) => void
}

export const ExportDialog: FC<ExportDialogProps> = ({ format, open, onOpenChange, children }) => {
    const guardClose = (e: Event) => {
        if (exportingRef.current) e.preventDefault()
    }

    return (
        <Dialog.Root
            open={open}
            onOpenChange={(val: boolean) => {
                if (!val && exportingRef.current) return // block close while exporting
                onOpenChange(val)
            }}
        >
            <Dialog.Trigger asChild>
                {children}
            </Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className="DialogOverlay" />
                <Dialog.Content
                    className="DialogContent _export"
                    onEscapeKeyDown={guardClose}
                    onInteractOutside={guardClose}
                >
                    {open && <DialogContent format={format} />}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
