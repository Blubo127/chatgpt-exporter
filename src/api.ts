import urlcat from 'urlcat'
import { apiUrl, baseUrl } from './constants'
import { getChatIdFromUrl, getConversationFromSharePage, isSharePage, isTemporaryChat } from './page'
import { getTemporaryChatId } from './temporaryChat'
import { blobToDataURL } from './utils/dom'
import { memorize } from './utils/memorize'
import { sleep } from './utils/utils'

interface ApiSession {
    accessToken: string
    authProvider: string
    expires: string
    user: {
        email: string
        groups: string[]
        // token's issued_at timestamp
        iat: number
        id: string
        // token's expiration timestamp
        idp: string
        image: string
        intercom_hash: string
        // whether the user has multi-factor authentication enabled
        mfa: boolean
        name: string
        picture: string
    }
}

type ModelSlug =
    | 'text-davinci-002-render-sha'
    | 'text-davinci-002-render-paid'
    | 'text-davinci-002-browse'
    | 'gpt-4'
    | 'gpt-4-browsing'
    | 'gpt-4o'
    | 'gpt-5-t-mini'
    | 'gpt-5-1-instant'
    | 'gpt-5-1-thinking'
    | 'gpt-5-2'

export interface Citation {
    start_ix: number
    end_ix: number
    citation_format_type: 'tether_og' & (string & {})
    metadata?: {
        extra?: {
            cited_message_idx: number
            evidence_text: string
        }
        text: string
        title: string
        type: 'webpage' & (string & {})
        url: string
    }
}

export interface ContentReferenceSource {
    title?: string
    url?: string
    attribution?: string
    supporting_websites?: ContentReferenceSource[]
}

export interface ContentReference {
    type: 'grouped_webpages' | 'sources_footnote' | 'nav_list' | 'alt_text' | 'webpage' | (string & {})
    /** The text that was matched in the content, e.g., "citeturn0search3" */
    matched_text?: string
    start_idx: number
    end_idx: number
    /** Pre-formatted markdown link, e.g., "([Title](url))" */
    alt?: string
    /** Array of actual reference items with URL and title */
    items?: ContentReferenceSource[]
    /** Sources shown in ChatGPT's end-of-answer source list */
    sources?: ContentReferenceSource[]
    fallback_items?: ContentReferenceSource[]
    safe_urls?: string[]
    refs?: string[]
    // Legacy fields (may still be present in some responses)
    url?: string
    title?: string
    attribution?: string
}

interface CiteMetadata {
    citation_format: {
        name: 'tether_og' & (string & {})
    }
    metadata_list: Array<{
        title: string
        url: string
        text: string
    }>
}

interface MessageMeta {
    aggregate_result?: {
        code: string
        final_expression_output?: string
        end_time: number
        jupyter_messages: unknown[]
        messages: Array<{
            image_url: string
            message_type: 'image'
            sender: 'server'
            time: number
            width: number
            height: number
        }>
        run_id: string
        start_time: number
        status: 'success' | 'error' & (string & {})
        update_time: number
    }
    args?: unknown
    command?: 'click' | 'search' | 'quote' | 'quote_lines' | 'scroll' & (string & {})
    finish_details?: {
        // stop: string
        stop_tokens?: number[]
        type: 'stop' | 'interrupted' & (string & {})
    }
    is_complete?: boolean
    model_slug?: ModelSlug & (string & {})
    parent_id?: string
    timestamp_?: 'absolute' & (string & {})
    citations?: Citation[]
    _cite_metadata?: CiteMetadata
    /** New-style content references for web search citations */
    content_references?: ContentReference[]
    /** Whether this message is hidden in the UI (e.g., internal system prompts) */
    is_visually_hidden_from_conversation?: boolean
    /** Duration of reasoning in seconds (from reasoning_recap messages) */
    finished_duration_sec?: number
    /** Reasoning activity title shown in the thinking panel */
    reasoning_title?: string
}

export type AuthorRole = 'system' | 'assistant' | 'user' | 'tool'

interface MultiModalInputImage {
    /**
     * hack: this come from the api in the form of `sediment://file-base64`, but we replace it
     * automatically in the api wrapper with a data uri
     */
    asset_pointer: string
    content_type: 'image_asset_pointer' & (string & {})
    fovea: number
    height: number
    size_bytes: number
    width: number
    metadata?: {
        dalle?: {
            gen_id: string
            prompt: string
            seed: number
            serialization_title: string
        }
    }
}

interface MultiModalInputAudio {
    content_type: 'audio_asset_pointer'
    audio_asset_pointer: string
    expiry_datetime: string
    format: string
    metadata: {
        start_timestamp: number
        end_timestamp: number
        pretokenized_vq: null
    }
    size_bytes: number
}

interface MultiModalAudioVideoAssetPointer {
    content_type: 'real_time_user_audio_video_asset_pointer'
    expiry_datetime: string
    frames_asset_pointers: unknown[]
    video_container_asset_pointer: null
    audio_asset_pointer: {
        expiry_datetime: string
        content_type: 'audio_asset_pointer'
        asset_pointer: string
        size_bytes: number
        format: string
        metadata: {
            start_timestamp: null
            end_timestamp: null
            pretokenized_vq: null
            interruptions: null
            original_audio_source: null
            transcription: null
            word_transcription: null
            start: number
            end: number
        }
    }
    audio_start_timestamp: number
}

interface MultiModalAudioTranscription {
    content_type: 'audio_transcription'
    decoding_id: null
    direction: 'in' | 'out'
    text: string
}

export interface ConversationNodeMessage {
    author: {
        role: AuthorRole
        name?: 'browser' | 'python' | 'file_search' & (string & {})
        metadata: unknown
    }
    content: {
        // chat response
        content_type: 'text'
        parts: string[]
    } | {
        // plugin response
        content_type: 'code'
        language: 'unknown' & (string & {})
        text: string
    } | {
        content_type: 'execution_output'
        text: string
    } | {
        content_type: 'user_editable_context'
        user_profile: string
        user_instructions: string
    } | {
        content_type: 'tether_quote'
        domain?: string
        text: string
        title: string
        url?: string
    } | {
        content_type: 'tether_browsing_code'
        // unknown
    } | {
        content_type: 'tether_browsing_display'
        result: string
        summary?: string
    } | {
        // multi-modal input
        content_type: 'multimodal_text'
        parts: Array<MultiModalAudioVideoAssetPointer | MultiModalAudioTranscription | MultiModalInputImage | MultiModalInputAudio | string>
    } | {
        content_type: 'model_editable_context'
        model_set_context: string
    } | {
        // Thinking/reasoning content from thinking models (hidden in UI)
        content_type: 'thoughts'
        thoughts: Array<{
            summary: string
            content: string
            chunks: string[]
            finished: boolean
        }>
    } | {
        // Reasoning recap showing "Thought for Xs" (hidden in UI)
        content_type: 'reasoning_recap'
        content: string
    }
    create_time?: number
    update_time?: number
    // end_turn: boolean
    id: string
    metadata?: MessageMeta
    recipient: 'all' | 'browser' | 'python' | 'dalle.text2im' & (string & {})
    channel?: string | null
    status: string
    end_turn?: boolean
    weight: number
}

export interface ThinkingContent {
    thoughts: Array<{ summary: string; content: string }>
    activities?: string[]
    durationSeconds?: number
}

export interface ConversationNode {
    children: string[]
    id: string
    message?: ConversationNodeMessage
    parent?: string
    thinking?: ThinkingContent
}

export interface ApiConversation {
    create_time: number
    conversation_id?: string
    current_node: string
    mapping: {
        [key: string]: ConversationNode
    }
    moderation_results: unknown[]
    title: string
    is_archived: boolean
    update_time: number
    safe_urls?: string[]
}

/**
 * Client-side annotation. The conversation endpoint never returns these — they
 * are transplanted from the list item, which is the only place that knows which
 * project a conversation was listed under.
 *
 * Must be stripped before writing the official JSON format, which is meant to
 * be byte-compatible with OpenAI's own `conversations.json`.
 */
export interface ProjectAnnotation {
    projectId?: string
    projectName?: string
}

export type ApiConversationWithId = ApiConversation & {
    id: string
} & ProjectAnnotation

export interface ApiConversationItem extends ProjectAnnotation {
    id: string
    title: string
    /** ISO 8601 string from the list endpoint (e.g. "2025-07-10T14:53:58.103234Z") */
    create_time: number | string
    /** ISO 8601 string from the list endpoint */
    update_time?: number | string
    /** True when the user has starred/pinned this conversation */
    is_starred?: boolean | null
    /** True for temporary chats that are not saved to history */
    is_temporary_chat?: boolean
    /** Non-null when the conversation belongs to a custom GPT or project */
    gizmo_id?: string | null
    /** How the conversation was initiated, e.g. "apple" for Siri/iOS, null for web/app */
    conversation_origin?: string | null
    /** ISO 8601 timestamp if the conversation is pinned, null otherwise */
    pinned_time?: string | null
    /** True when this conversation is archived */
    is_archived?: boolean
    /** True when memory is disabled for this conversation */
    is_do_not_remember?: boolean | null
}

export interface ApiConversations {
    // what is this for?
    has_missing_conversations: boolean
    items: ApiConversationItem[]
    limit: number
    offset: number
    total: number | null
    cursor?: string | null
}

/// "Gizmos" are what OpenAI calls "projects" or other GPTs in the UI
export interface ApiGizmo {
    // weird nesting but ok
    gizmo: { gizmo: ApiProjectInfo }
    conversations: { itmes: ApiConversationItem[] }
}

export interface ApiProjectInfo {
    id: string
    organization_id: string
    display: { name: string; description: string }
    // todo: support exporting project context
}

interface ApiAccountsCheckAccountDetail {
    account_user_role: 'account-owner' | string
    account_user_id: string | null
    processor: Record<string, boolean>
    account_id: string | null
    organization_id?: string | null
    is_most_recent_expired_subscription_gratis: boolean
    has_previously_paid_subscription: boolean
    name?: string | null
    profile_picture_id?: string | null
    profile_picture_url?: string | null
    structure: 'workspace' | 'personal'
    plan_type: 'team' | 'free'
    is_deactivated: boolean
    promo_data: Record<string, unknown>
}

interface ApiAccountsCheckEntitlement {
    subscription_id?: string | null
    has_active_subscription?: boolean
    subscription_plan?: 'chatgptteamplan' | 'chatgptplusplan'
    expires_at?: string | null
    billing_period?: 'monthly' | string | null
}

interface ApiAccountsCheckAccount {
    account: ApiAccountsCheckAccountDetail
    features: string[]
    entitlement: ApiAccountsCheckEntitlement
    last_active_subscription?: Record<string, unknown> | null
    is_eligible_for_yearly_plus_subscription: boolean
}

interface ApiAccountsCheck {
    accounts: {
        [key: string]: ApiAccountsCheckAccount
    }
    account_ordering: string[]
}

type ApiFileDownload = {
    status: 'success'
    /** signed download url */
    download_url: string
    metadata: {} | null
    file_name: string | null
    file_size_bytes: number | null
    mimedata: string | null
    mime_type: string | null
    /** iso8601 datetime string */
    creation_time: string | null
} | {
    status: 'error'
    error_code: string
    error_message: string | null
}

// eslint-disable-next-line no-restricted-syntax
const enum ChatGPTCookie {
    AgeVerification = 'oai-av-seen',
    AllowNonessential = 'oai-allow-ne',
    DeviceId = 'oai-did',
    DomainMigrationSourceCompleted = 'oai-dm-src-c-240329',
    DomainMigrationTargetCompleted = 'oai-dm-tgt-c-240329',
    HasClickedOnTryItFirstLink = 'oai-tif-20240402',
    HasLoggedInBefore = 'oai-hlib',
    HideLoggedOutBanner = 'hide-logged-out-banner',
    IntercomDeviceIdDev = 'intercom-device-id-izw1u7l7',
    IntercomDeviceIdProd = 'intercom-device-id-dgkjq2bp',
    IpOverride = 'oai-ip-country',
    IsEmployee = '_oaiauth',
    IsPaidUser = '_puid',
    LastLocation = 'oai-ll',
    SegmentUserId = 'ajs_user_id',
    SegmentUserTraits = 'ajs_user_traits',
    ShowPaymentModal = 'ui-show-payment-modal',
    TempEnableUnauthedCompliance = 'temp-oai-compliance',
    Workspace = '_account',
}

const sessionApi = urlcat(baseUrl, '/api/auth/session')
const conversationApi = (id: string) => urlcat(apiUrl, '/conversation/:id', { id })
const conversationsApi = (offset: number, limit: number) => urlcat(apiUrl, '/conversations', { offset, limit })
// `post_id` is omitted rather than sent empty: urlcat renders `post_id=` for an
// empty string, which is not what the web app sends and is a candidate for the
// blanket 403s seen on this endpoint.
const fileDownloadApi = (id: string) => urlcat(apiUrl, '/files/download/:id', { id, inline: false })
const projectsApi = (cursor: number | null) => urlcat(apiUrl, '/gizmos/snorlax/sidebar', { conversations_per_gizmo: 0, cursor })
const projectConversationsApi = (gizmo: string, cursor: string | number, limit: number) => urlcat(apiUrl, '/gizmos/:gizmo/conversations', { gizmo, cursor, limit })
const accountsCheckApi = urlcat(apiUrl, '/accounts/check/v4-2023-04-27')

export async function getCurrentChatId(): Promise<string> {
    if (isSharePage()) {
        return `__share__${getChatIdFromUrl()}`
    }

    // A temporary chat is absent from the history list and never puts its id in
    // the URL, so without this the lookup below would fall through to the most
    // recent conversation and export the wrong chat. Guarded by
    // `checkIfTemporaryChatIsExportable` at every export entry point.
    if (isTemporaryChat()) {
        const temporaryChatId = getTemporaryChatId()
        if (!temporaryChatId) throw new Error('No temporary chat id found.')
        return temporaryChatId
    }

    const chatId = getChatIdFromUrl()
    if (chatId) return chatId

    const conversations = await fetchConversations()
    if (conversations && conversations.items.length > 0) {
        return conversations.items[0].id
    }

    throw new Error('No chat id found.')
}

/**
 * Dump everything needed to explain an image failure — once per page load.
 *
 * Repeating this for hundreds of assets is what made the original console
 * unreadable, but the first one is genuinely worth a paragraph: which pointer,
 * which URL, what the server said, and whether a workspace account header was
 * attached, since a Team account reaching the wrong workspace is a plausible
 * cause of a blanket 403.
 */
let assetFailureReported = false
async function reportFirstAssetFailure(pointer: string, error: unknown) {
    if (assetFailureReported) return
    assetFailureReported = true
    let accountId: string | null = null
    try {
        accountId = await getTeamAccountId()
    }
    catch {
        // Diagnostics must never become a second failure.
    }
    console.warn(
        '[Exporter] First image asset failure — details below.\n'
        + `  pointer     : ${pointer}\n`
        + `  request url : ${fileDownloadApi(pointer.replace(/^\w+:\/\//, ''))}\n`
        + `  error       : ${error instanceof Error ? error.message : String(error)}\n`
        + `  account hdr : ${accountId ?? '(none — personal account)'}\n`
        + '  Conversations still export; images stay as links rather than being inlined.',
    )
}

/**
 * Nothing in a bulk export may wait forever.
 *
 * There was no timeout anywhere in this file, so a single request the server
 * accepted but never answered stalled its worker permanently: the enclosing
 * `Promise.all` never settled, the queue's in-flight count never dropped, every
 * other worker parked waiting for headroom, and the export froze without
 * emitting a single further log line.
 */
const API_TIMEOUT_MS = 60_000
const ASSET_TIMEOUT_MS = 30_000

async function fetchWithTimeout(url: string, options: RequestInit | undefined, timeoutMs: number): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        return await fetch(url, { ...options, signal: controller.signal })
    }
    catch (error) {
        if (controller.signal.aborted) {
            throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s: ${url}`)
        }
        throw error
    }
    finally {
        clearTimeout(timer)
    }
}

/**
 * How many of a conversation's images are fetched at once.
 *
 * This used to be an unbounded `Promise.all` over every image in the
 * conversation: a chat with 57 images opened 57 requests at once, and once bulk
 * export began running 5 conversations in parallel, close to three hundred.
 *
 * The cap is deliberately generous rather than small. Bounding this too tightly
 * is its own regression — a 57-image conversation at a cap of 4 takes fifteen
 * round-trip waves instead of one. 12 keeps the worst case near 60 in-flight
 * requests, which HTTP/2 handles comfortably, without serialising the common
 * case. The real protection against a broken file service is the breaker below.
 */
const ASSET_CONCURRENCY = 12

/**
 * Assets fail as a group, not individually: if the account cannot read the file
 * service at all, every image in a 3000-conversation export costs a round trip
 * to learn the same thing. Trip a breaker after a long unbroken failure run and
 * stop paying for it. Any success resets the count.
 */
const ASSET_FAILURE_LIMIT = 40
let consecutiveAssetFailures = 0
let assetFetchDisabled = false

/** Exposed so a fresh export can retry assets that failed in an earlier run. */
export function resetAssetFetchBreaker() {
    consecutiveAssetFailures = 0
    assetFetchDisabled = false
    assetFailureReported = false
}

async function runWithConcurrency(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
    let next = 0
    const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
        while (next < tasks.length) {
            const task = tasks[next++]
            await task()
        }
    })
    await Promise.all(workers)
}

async function fetchImageFromPointer(uri: string) {
    const pointer = uri.replace('sediment://', '')
    // Asset lookups get the shorter budget: they are optional enrichment, and a
    // stalled file service should not hold a conversation hostage for a minute.
    const imageDetails = await fetchApi<ApiFileDownload>(fileDownloadApi(pointer), undefined, ASSET_TIMEOUT_MS)
    if (imageDetails.status === 'error') {
        console.error('Failed to fetch image asset', imageDetails.error_code, imageDetails.error_message)
        return null
    }

    const image = await fetchWithTimeout(imageDetails.download_url, undefined, ASSET_TIMEOUT_MS)
    const blob = await image.blob()
    const base64 = await blobToDataURL(blob)
    return base64.replace(/^data:.*?;/, `data:${image.headers.get('content-type')};`)
}

/** replaces `sediment://` pointers with data uris containing the image */
/** avoid errors in parsing multimodal parts we don't understand */
async function replaceImageAssets(conversation: ApiConversation): Promise<void> {
    const isMultiModalInputImage = (part: any): part is MultiModalInputImage => {
        return typeof part === 'object'
        && part !== null
        && 'content_type' in part
        && part.content_type === 'image_asset_pointer'
        && 'asset_pointer' in part
        && typeof part.asset_pointer === 'string'
        && part.asset_pointer.startsWith('sediment://')
    }

    const imageAssets = Object.values(conversation.mapping).flatMap((node) => {
        if (!node.message) return []
        if (node.message.content.content_type !== 'multimodal_text') return []

        return (Array.isArray(node.message.content.parts) ? node.message.content.parts : [])
            .filter(isMultiModalInputImage)
    })

    const executionOutputs = Object.values(conversation.mapping).flatMap((node) => {
        if (!node.message) return []
        if (node.message.content.content_type !== 'execution_output') return []
        if (!node.message.metadata?.aggregate_result?.messages) return []

        return node.message.metadata.aggregate_result.messages
            .filter(msg => msg.message_type === 'image')
    })

    const attempt = async (fetchOne: () => Promise<string | null>, apply: (value: string) => void, pointer: string) => {
        if (assetFetchDisabled) return
        try {
            const value = await fetchOne()
            if (value) {
                apply(value)
                consecutiveAssetFailures = 0
            }
        }
        catch (error) {
            await reportFirstAssetFailure(pointer, error)
            consecutiveAssetFailures++
            if (consecutiveAssetFailures === ASSET_FAILURE_LIMIT) {
                assetFetchDisabled = true
                console.warn(
                    `[Exporter] ${ASSET_FAILURE_LIMIT} image downloads failed in a row — skipping image embedding for the rest of this export. `
                    + 'Conversations still export; images stay as links instead of being inlined.',
                )
            }
            console.error('Failed to fetch image asset', error)
        }
    }

    await runWithConcurrency([
        ...imageAssets.map(asset => () => attempt(
            () => fetchImageFromPointer(asset.asset_pointer),
            (value) => { asset.asset_pointer = value },
            asset.asset_pointer,
        )),
        ...executionOutputs.map(msg => () => attempt(
            () => fetchImageFromPointer(msg.image_url),
            (value) => { msg.image_url = value },
            msg.image_url,
        )),
    ], ASSET_CONCURRENCY)
}

export async function fetchConversation(chatId: string, shouldReplaceAssets: boolean): Promise<ApiConversationWithId> {
    if (chatId.startsWith('__share__')) {
        const id = chatId.replace('__share__', '')
        const shareConversation = getConversationFromSharePage() as ApiConversation
        await replaceImageAssets(shareConversation)

        return {
            id,
            ...shareConversation,
        }
    }

    const url = conversationApi(chatId)
    const conversation = await fetchApi<ApiConversation>(url)

    if (shouldReplaceAssets) {
        await replaceImageAssets(conversation)
    }

    return {
        id: chatId,
        ...conversation,
    }
}

/**
 * Backoff policy for list endpoints.
 *
 * Deliberately shorter than the one `RequestQueue` uses for exports: that runs
 * unattended in the background, whereas this runs while the user watches the
 * dialog, and the walk is sequential so a stalled project blocks every project
 * after it. A server-supplied `Retry-After` is still honoured in full — only
 * our own speculative backoff is scaled down.
 */
const LIST_MAX_RATE_RETRIES = 2
const LIST_BASE_PAUSE_MS = 10_000
const LIST_MAX_PAUSE_MS = 60_000
/**
 * Breather between two projects in a merged walk. Kept small on purpose: a Team
 * workspace can have dozens of projects and this is paid on every dialog open,
 * so it is spacing rather than throttling — `withListRetry` is what actually
 * handles a 429.
 */
const SOURCE_PACING_MS = 150

/**
 * Retry a list request through 429s.
 *
 * A merged walk hits a dozen-plus endpoints back to back, so rate limiting is
 * the expected case rather than the exceptional one. A server `Retry-After` is
 * always honoured in full — retrying sooner than it asks is a guaranteed 429 —
 * and our own backoff is capped, same rule as `RequestQueue`.
 */
async function withListRetry<T>(fn: () => Promise<T>, isCancelled?: () => boolean): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn()
        }
        catch (error) {
            if (!(error instanceof RateLimitError) || attempt > LIST_MAX_RATE_RETRIES) throw error
            const backoff = LIST_BASE_PAUSE_MS * (2 ** (attempt - 1))
            const pauseMs = Math.max(error.retryAfterMs, Math.min(LIST_MAX_PAUSE_MS, backoff))
            console.warn(`[Exporter] Conversation list rate limited (429). Pausing ${Math.round(pauseMs / 1000)}s`)
            await sleep(pauseMs)
            if (isCancelled?.()) throw error
        }
    }
}

export async function fetchProjects(): Promise<ApiProjectInfo[]> {
    let cursor: number | null = null
    const allItems: ApiGizmo[] = []
    while (true) {
        const url = projectsApi(cursor)
        // Without this a single 429 here degrades the merged scope to main-list
        // only, which is indistinguishable from the bug it exists to fix.
        const { items, cursor: nextCursor = null } = await withListRetry(() => fetchApi<{ cursor: number | null; items: ApiGizmo[] }>(url))
        cursor = nextCursor
        allItems.push(...items)
        if (nextCursor === null) break
    }

    return allItems.map(gizmo => (gizmo.gizmo.gizmo))
}

async function fetchConversations(offset = 0, limit = 20, project: string | null = null): Promise<ApiConversations> {
    if (project) {
        return fetchProjectConversations(project, offset, limit)
    }
    const url = conversationsApi(offset, limit)
    return fetchApi(url)
}

async function fetchProjectConversations(project: string, cursor: string | number = 0, limit = 20): Promise<ApiConversations> {
    const url = projectConversationsApi(project, cursor, limit)
    const { items, cursor: nextCursor } = await fetchApi<{ items: ApiConversationItem[]; cursor: string | null }>(url)
    return {
        has_missing_conversations: false,
        items,
        limit,
        offset: typeof cursor === 'number' ? cursor : 0,
        total: null,
        cursor: nextCursor ?? null,
    }
}

/**
 * Fetch a single page of conversations.
 * Useful for "load more" functionality in the UI — call this after the initial
 * full load to append additional pages without re-fetching everything.
 *
 * `position` is a numeric offset for the main list but an opaque cursor for
 * project conversations, so callers must pass back whatever the previous page
 * reported rather than deriving it from how many items they already hold.
 */
export async function fetchConversationsPage(
    project: string | null,
    position: string | number,
    limit: number,
): Promise<ApiConversations> {
    if (project) return fetchProjectConversations(project, position, limit)
    return fetchConversations(typeof position === 'number' ? position : 0, limit)
}

export async function fetchAllConversations(project: string | null = null, maxConversations = 1000, onBatch?: (batch: ApiConversationItem[]) => void, onHasMore?: (hasMore: boolean, nextPosition: string | number) => void): Promise<ApiConversationItem[]> {
    const conversations: ApiConversationItem[] = []
    const limit = project === null ? 100 : 50 // gizmos api uses a smaller limit
    let offset = 0
    let cursor: string | number = 0 // project conversations use alphanumeric cursors
    while (true) {
        try {
            const result: ApiConversations = project === null
                ? await fetchConversations(offset, limit)
                : await fetchProjectConversations(project, cursor, limit)
            if (!result.items) {
                // Handle potential API errors or empty responses
                console.warn('fetchAllConversations received no items at offset:', offset)
                break
            }
            conversations.push(...result.items)
            if (result.items.length === 0) break
            onBatch?.(result.items)
            // Stop if the API signals no more pages (no total count and no next cursor)
            if (result.total == null && result.cursor == null) break
            // Advance before the limit checks below, so that a run cut short by
            // maxConversations still leaves `cursor` pointing at the next page
            // for "load more" rather than at the page just consumed.
            // Use the alphanumeric cursor for project conversations, fall back to numeric offset otherwise
            if (result.cursor != null) {
                cursor = result.cursor
            }
            else {
                offset += limit
            }
            // Stop if we've reached the total reported by the API OR the user-defined limit
            if (result.total !== null && offset >= result.total) break
            if (conversations.length >= maxConversations) break
        }
        catch (error) {
            console.error('Error fetching conversations batch:', error)
            break
        }
    }
    // Ensure we don't return more than the requested limit if the last batch pushed us over
    const result = conversations.slice(0, maxConversations)
    // Let the caller know whether the fetch was cut off by the user limit vs the API having no more
    // data, and where to resume from — projects page by opaque cursor, not by offset, so "load more"
    // cannot reconstruct the position from the number of items it already holds.
    onHasMore?.(result.length >= maxConversations, project === null ? result.length : cursor)
    return result
}

/**
 * One list endpoint in a merged walk: the main history, or a single project.
 *
 * Keyed by `projectId` rather than by position in an array — `projects` is
 * async React state, so an index captured before a refetch can silently resume
 * against the wrong project.
 */
export interface SourceCursor {
    /** null = the main /conversations list; otherwise a gizmo (project) id */
    projectId: string | null
    projectName?: string
    /** Numeric offset for the main list, opaque cursor for a project. Never derived from item count. */
    position: string | number
    /** The API reported no further pages */
    done: boolean
    /** Set when the source aborted on an error. Unlike `done`, this is retryable. */
    failed?: string
    fetched: number
}

export interface MergedWalkState {
    sources: SourceCursor[]
}

export function planMergedSources(projects: ApiProjectInfo[]): MergedWalkState {
    return {
        sources: [
            { projectId: null, position: 0, done: false, fetched: 0 },
            ...projects.map(p => ({
                projectId: p.id,
                projectName: p.display.name,
                position: 0 as string | number,
                done: false,
                fetched: 0,
            })),
        ],
    }
}

export interface MergedFetchCallbacks {
    onBatch: (batch: ApiConversationItem[], source: SourceCursor) => void
    onSourceError?: (source: SourceCursor, error: unknown) => void
    /** Checked before every request, so abandoning a scope stops the walk instead of just discarding its results */
    isCancelled?: () => boolean
}

/**
 * Walk the main conversation list and every project, in order, annotating each
 * item with the project it came from.
 *
 * `perSourceBudget` is deliberately per source rather than a single pool shared
 * across all of them. A Team account whose main history alone exceeds the
 * budget would drain a shared pool before reaching the first project and see no
 * project conversations at all — exactly the bug this function exists to fix.
 * `globalCap` is only a circuit breaker for pathological workspaces; hitting it
 * leaves the state resumable so "load more" can continue.
 *
 * Resumable: every call sweeps all sources that are not finished yet and grants
 * each of them a fresh `perSourceBudget`, so calling it again is what "load
 * more" does. Progress lives on the cursors themselves, not on a walk index.
 */
export async function fetchMergedConversations(
    state: MergedWalkState,
    perSourceBudget: number,
    globalCap: number,
    cb: MergedFetchCallbacks,
): Promise<{ state: MergedWalkState; hasMore: boolean }> {
    const projectsById = new Map<string, string | undefined>(
        state.sources.filter(s => s.projectId).map(s => [s.projectId as string, s.projectName] as const),
    )
    let takenThisRun = 0
    let cancelled = false
    /** Only pace *between* sources — a trailing sleep just delays the result. */
    let needsPacing = false

    for (const source of state.sources) {
        if (cancelled || takenThisRun >= globalCap) break
        if (source.done || source.failed) continue

        if (needsPacing) await sleep(SOURCE_PACING_MS)
        needsPacing = true

        const limit = source.projectId === null ? 100 : 50 // gizmos api uses a smaller limit
        let takenFromSource = 0

        while (takenFromSource < perSourceBudget && takenThisRun < globalCap) {
            if (cb.isCancelled?.()) {
                cancelled = true
                break
            }

            try {
                const result: ApiConversations = source.projectId === null
                    ? await withListRetry(() => fetchConversations(source.position as number, limit), cb.isCancelled)
                    : await withListRetry(() => fetchProjectConversations(source.projectId as string, source.position, limit), cb.isCancelled)

                if (cb.isCancelled?.()) {
                    cancelled = true
                    break
                }

                const items = result.items ?? []
                if (items.length === 0) {
                    source.done = true
                    break
                }

                for (const item of items) {
                    if (source.projectId !== null) {
                        item.projectId = source.projectId
                        item.projectName = source.projectName
                    }
                    else if (item.gizmo_id && projectsById.has(item.gizmo_id)) {
                        // The main list may surface project chats too. Only label ids
                        // we recognise as projects — gizmo_id is also set for custom
                        // GPTs, which are not projects and must not get a folder.
                        item.projectId = item.gizmo_id
                        item.projectName = projectsById.get(item.gizmo_id)
                    }
                }

                source.fetched += items.length
                takenFromSource += items.length
                takenThisRun += items.length
                cb.onBatch(items, source)

                if (result.cursor != null) {
                    source.position = result.cursor
                }
                else if (result.total != null) {
                    source.position = (source.position as number) + limit
                    if ((source.position as number) >= result.total) {
                        source.done = true
                        break
                    }
                }
                else {
                    // Neither a next cursor nor a total: no way to ask for more.
                    source.done = true
                    break
                }
            }
            catch (error) {
                // One project failing must not abort the whole merge — record it
                // so the UI can say so, then carry on with the next source.
                console.error('[Exporter] Failed to list conversations for', source.projectName ?? 'main list', error)
                source.failed = error instanceof Error ? error.message : String(error)
                cb.onSourceError?.(source, error)
                break
            }
        }
    }

    const hasMore = state.sources.some(s => !s.done && !s.failed)
    return { state, hasMore }
}

export async function archiveConversation(chatId: string): Promise<boolean> {
    const url = conversationApi(chatId)
    const { success } = await fetchApi<{ success: boolean }>(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_archived: true }),
    })
    return success
}

export async function deleteConversation(chatId: string): Promise<boolean> {
    const url = conversationApi(chatId)
    const { success } = await fetchApi<{ success: boolean }>(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_visible: false }),
    })
    return success
}

/**
 * Thrown when the API responds with 429 Too Many Requests.
 * Carries the wait time from the `Retry-After` header (or a safe default).
 */
export class RateLimitError extends Error {
    /** Milliseconds to wait before retrying */
    readonly retryAfterMs: number
    constructor(retryAfterHeader: string | null) {
        super('Too Many Requests (429)')
        this.name = 'RateLimitError'
        const secs = retryAfterHeader != null ? Number.parseInt(retryAfterHeader, 10) : Number.NaN
        // Default to 30 s if the header is missing or unparseable
        this.retryAfterMs = Number.isFinite(secs) && secs > 0 ? secs * 1000 : 30_000
    }
}

/** Header names ChatGPT might use for rate-limit signalling */
const RATE_LIMIT_HEADERS = [
    'retry-after',
    'x-ratelimit-limit-requests',
    'x-ratelimit-remaining-requests',
    'x-ratelimit-reset-requests',
    'x-ratelimit-limit-tokens',
    'x-ratelimit-remaining-tokens',
    'x-ratelimit-reset-tokens',
]

function logRateLimitHeaders(response: Response) {
    const found: Record<string, string> = {}
    for (const h of RATE_LIMIT_HEADERS) {
        const val = response.headers.get(h)
        if (val != null) found[h] = val
    }
    if (Object.keys(found).length > 0) {
        // eslint-disable-next-line no-console
        console.info('[Exporter] Rate-limit headers:', found)
    }
}

async function fetchApi<T>(url: string, options?: RequestInit, timeoutMs = API_TIMEOUT_MS): Promise<T> {
    const accessToken = await getAccessToken()
    const accountId = await getTeamAccountId()

    const response = await fetchWithTimeout(url, {
        ...options,
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Authorization': `Bearer ${accessToken}`,
            ...(accountId ? { 'Chatgpt-Account-Id': accountId } : {}),
            ...options?.headers,
        },
    }, timeoutMs)

    logRateLimitHeaders(response)

    if (!response.ok) {
        if (response.status === 429) {
            throw new RateLimitError(response.headers.get('Retry-After'))
        }
        throw await describeFailure(response, url)
    }
    return response.json()
}

/**
 * Build an error that actually says what went wrong.
 *
 * `statusText` is always the empty string over HTTP/2, so every failure used to
 * surface as a bare `Error` with no message — a console full of "Failed to
 * fetch image asset Error" that named neither the status nor the reason. The
 * body is where ChatGPT explains itself, so read it.
 */
async function describeFailure(response: Response, url: string): Promise<Error> {
    let detail = ''
    try {
        const body = (await response.text()).trim()
        if (body) detail = body.length > 300 ? `${body.slice(0, 300)}…` : body
    }
    catch {
        // A body we cannot read is no reason to lose the status code.
    }
    const where = url.replace(apiUrl, '')
    return new Error(`HTTP ${response.status} on ${where}${detail ? ` — ${detail}` : ''}`)
}

/**
 * Lightweight probe: fetch exactly 1 conversation to check whether the API
 * is currently accepting requests. Returns a status object that the UI can
 * display before the user starts a large export.
 */
export async function probeApi(): Promise<{
    ok: boolean
    retryAfterMs?: number
    rateLimitHeaders: Record<string, string>
}> {
    const accessToken = await getAccessToken()
    const accountId = await getTeamAccountId()
    const url = conversationsApi(0, 1)

    const response = await fetch(url, {
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Authorization': `Bearer ${accessToken}`,
            ...(accountId ? { 'Chatgpt-Account-Id': accountId } : {}),
        },
    })

    const rateLimitHeaders: Record<string, string> = {}
    for (const h of RATE_LIMIT_HEADERS) {
        const val = response.headers.get(h)
        if (val != null) rateLimitHeaders[h] = val
    }

    if (!response.ok) {
        if (response.status === 429) {
            const secs = response.headers.get('retry-after')
            const ms = secs ? Number.parseInt(secs, 10) * 1000 : 60_000
            return { ok: false, retryAfterMs: ms, rateLimitHeaders }
        }
        return { ok: false, rateLimitHeaders }
    }

    return { ok: true, rateLimitHeaders }
}

async function _fetchSession(): Promise<ApiSession> {
    const response = await fetch(sessionApi)
    if (!response.ok) {
        throw await describeFailure(response, sessionApi)
    }
    return response.json()
}

const fetchSession = memorize(_fetchSession)

async function getAccessToken(): Promise<string> {
    const session = await fetchSession()
    return session.accessToken
}

async function _fetchAccountsCheck(): Promise<ApiAccountsCheck> {
    const accessToken = await getAccessToken()

    const response = await fetch(accountsCheckApi, {
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Authorization': `Bearer ${accessToken}`,
        },
    })
    if (!response.ok) {
        throw await describeFailure(response, accountsCheckApi)
    }
    return response.json()
}

const fetchAccountsCheck = memorize(_fetchAccountsCheck)

const getCookie = (key: string) => document.cookie.match(`(^|;)\\s*${key}\\s*=\\s*([^;]+)`)?.pop() || ''

let workspaceLookupReported = false

/**
 * Resolve the workspace account header, or nothing.
 *
 * This is optional enrichment, but `fetchApi` awaited it directly, so a failing
 * account check took down every request that needed it rather than merely
 * omitting a header. It now degrades instead of throwing.
 *
 * The mismatch case is reported once because it is otherwise invisible and has
 * real consequences: a Team member whose workspace cookie does not resolve gets
 * requests scoped to their personal account, which is a plausible way for
 * conversations to load while their file attachments come back 403.
 */
export async function getTeamAccountId(): Promise<string | null> {
    const workspaceId = getCookie(ChatGPTCookie.Workspace)
    if (!workspaceId) return null

    let accountsCheck: ApiAccountsCheck
    try {
        accountsCheck = await fetchAccountsCheck()
    }
    catch (error) {
        if (!workspaceLookupReported) {
            workspaceLookupReported = true
            console.warn('[Exporter] Could not read the account list; requests will go out without a workspace header.', error)
        }
        return null
    }

    const account = accountsCheck.accounts[workspaceId]
    if (account) return account.account.account_id

    if (!workspaceLookupReported) {
        workspaceLookupReported = true
        console.warn(
            `[Exporter] Workspace cookie "${workspaceId}" is not in the account list `
            + `(known: ${Object.keys(accountsCheck.accounts ?? {}).join(', ') || 'none'}). `
            + 'Requests will be scoped to the personal account, which can make workspace files return 403.',
        )
    }
    return null
}

export interface ConversationResult {
    id: string
    title: string
    modelSlug: string
    model: string
    createTime: number
    updateTime: number
    conversationNodes: ConversationNode[]
    projectName?: string
    projectId?: string
}

export function shouldSkipMessageInExport(message?: ConversationNodeMessage): boolean {
    if (!message || !message.content) return true

    // ChatGPT is talking to tool
    if (message.recipient !== 'all') return true

    // Skip "thinking" content (hidden reasoning steps from thinking models)
    if (message.content.content_type === 'thoughts') return true
    if (message.content.content_type === 'reasoning_recap') return true

    // Skip messages marked as visually hidden (e.g., internal system prompts)
    if (message.metadata?.is_visually_hidden_from_conversation) return true

    // Skip tool's intermediate message.
    if (message.author.role === 'tool') {
        if (message.author.name === 'file_search') return true

        const hasExecutionImages = message.content.content_type === 'execution_output'
            && !!message.metadata?.aggregate_result?.messages?.some(msg => msg.message_type === 'image')

        const hasMultimodalImage = message.content.content_type === 'multimodal_text'
            && message.content.parts.some((part) => {
                return typeof part !== 'string'
                    && part.content_type === 'image_asset_pointer'
            })

        if (!hasExecutionImages && !hasMultimodalImage) {
            return true
        }
    }

    return false
}

const ModelMapping: { [key in ModelSlug]: string } & { [key: string]: string } = {
    'text-davinci-002-render-sha': 'GPT-3.5',
    'text-davinci-002-render-paid': 'GPT-3.5',
    'text-davinci-002-browse': 'GPT-3.5',
    'gpt-4-browsing': 'GPT-4 (Browser)',
    'gpt-4o': 'GPT-4o',
    'gpt-5-t-mini': 'GPT-5',
    'gpt-5-1-instant': 'GPT-5.1',
    'gpt-5-1-thinking': 'GPT-5.1',
    'gpt-5-2': 'GPT-5.2',

    // fuzzy matching
    'gpt-4': 'GPT-4',
    'gpt-5': 'GPT-5',
    'text-davinci-002': 'GPT-3.5',
}

export interface ProcessConversationOptions {
    enableThinking?: boolean
}

/**
 * Process a whole batch, dropping anything the API returned in a shape we
 * cannot parse.
 *
 * `processConversation` throws on a conversation with no usable start node. A
 * bare `.map()` over a batch therefore let one malformed conversation abort the
 * entire archive — and since the batch handler did not catch, the export stalled
 * with no message at all. Losing one conversation is far better than losing the
 * other ninety-nine, so failures are logged and skipped.
 */
export function processConversations(
    apiConversations: ApiConversationWithId[],
    options?: ProcessConversationOptions,
): Array<{ conversation: ConversationResult; raw: ApiConversationWithId }> {
    const processed: Array<{ conversation: ConversationResult; raw: ApiConversationWithId }> = []
    for (const raw of apiConversations) {
        try {
            processed.push({ conversation: processConversation(raw, options), raw })
        }
        catch (error) {
            console.error('[Exporter] Skipping a conversation that could not be parsed:', raw.id, raw.title, error)
        }
    }
    return processed
}

export function processConversation(conversation: ApiConversationWithId, options?: ProcessConversationOptions): ConversationResult {
    const title = conversation.title || 'ChatGPT Conversation'
    const createTime = conversation.create_time
    const updateTime = conversation.update_time
    const { model, modelSlug } = extractModel(conversation.mapping)

    const startNodeId = conversation.current_node
        || Object.values(conversation.mapping).find(node => !node.children || node.children.length === 0)?.id
    if (!startNodeId) throw new Error('Failed to find start node.')

    const conversationNodes = extractConversationResult(conversation.mapping, startNodeId)
    const mergedConversationNodes = mergeContinuationNodes(conversationNodes)

    if (options?.enableThinking) {
        attachThinkingToNodes(conversation.mapping, mergedConversationNodes, startNodeId)
    }

    return {
        id: conversation.id,
        title,
        model,
        modelSlug,
        createTime,
        updateTime,
        conversationNodes: mergedConversationNodes,
        // Carried through from the list item so bulk exports can group by project
        projectId: conversation.projectId,
        projectName: conversation.projectName,
    }
}

function extractModel(conversationMapping: Record<string, ConversationNode>) {
    let model = ''
    const modelSlug = Object.values(conversationMapping).find(node => node.message?.metadata?.model_slug)?.message?.metadata?.model_slug || ''
    if (modelSlug) {
        if (ModelMapping[modelSlug]) {
            model = ModelMapping[modelSlug]
        }
        else {
            Object.keys(ModelMapping).forEach((key) => {
                if (modelSlug.startsWith(key)) {
                    model = key
                }
            })
        }
    }

    return {
        model,
        modelSlug,
    }
}

function extractConversationResult(conversationMapping: Record<string, ConversationNode>, startNodeId: string): ConversationNode[] {
    const result: ConversationNode[] = []
    let currentNodeId: string | undefined = startNodeId

    while (currentNodeId) {
        const node: ConversationNode = conversationMapping[currentNodeId]
        if (!node) {
            break // Node not found
        }

        if (node.parent === undefined) {
            break // Stop at root message.
        }

        if (
            // Skip system messages
            node.message?.author.role !== 'system'
            // Skip model memory context
            && node.message?.content.content_type !== 'model_editable_context'
            // Skip user custom instructions
            && node.message?.content.content_type !== 'user_editable_context'
            // Skip hidden/tool-only messages that should not appear in exported output
            && !shouldSkipMessageInExport(node.message)
        ) {
            result.unshift(node)
        }

        currentNodeId = node.parent
    }

    return result
}

/**
 * Merge continuation nodes generated by official continuation
 * to improve the readability of the conversation. (#146)
 */
function mergeContinuationNodes(nodes: ConversationNode[]): ConversationNode[] {
    const result: ConversationNode[] = []
    for (const node of nodes) {
        const prevNode = result[result.length - 1]
        if (
            prevNode?.message?.author.role === 'assistant' && node.message?.author.role === 'assistant'
         && prevNode.message.recipient === 'all' && node.message.recipient === 'all'
         && prevNode.message.content.content_type === 'text' && node.message.content.content_type === 'text'
        ) {
            const separator = prevNode.message.channel !== node.message.channel ? '\n\n' : ''
            prevNode.message.content.parts[prevNode.message.content.parts.length - 1] += separator + node.message.content.parts[0]
            prevNode.message.content.parts.push(...node.message.content.parts.slice(1))

            if (node.message.metadata) {
                const prevMeta = (prevNode.message.metadata ??= {} as any)
                if (node.message.metadata.citations?.length) {
                    prevMeta.citations = [
                        ...(prevMeta.citations || []),
                        ...node.message.metadata.citations,
                    ]
                }
                if (node.message.metadata.content_references?.length) {
                    prevMeta.content_references = [
                        ...(prevMeta.content_references || []),
                        ...node.message.metadata.content_references,
                    ]
                }
            }
        }
        else {
            result.push(node)
        }
    }
    return result
}

/**
 * Walk the raw conversation mapping and attach thinking/reasoning content
 * to the corresponding assistant response nodes.
 */
function hasThinkingContent(thinking: ThinkingContent): boolean {
    return thinking.thoughts.length > 0
        || (thinking.activities != null && thinking.activities.length > 0)
}

function attachThinkingToNodes(
    mapping: Record<string, ConversationNode>,
    resultNodes: ConversationNode[],
    startNodeId: string,
): void {
    const resultNodeIds = new Set(resultNodes.map(n => n.id))

    let currentNodeId: string | undefined = startNodeId
    let targetNodeId: string | null = null
    let thinking: ThinkingContent = { thoughts: [] }

    while (currentNodeId) {
        const node: ConversationNode = mapping[currentNodeId]
        if (!node || node.parent === undefined) break

        const message = node.message
        if (message?.content) {
            const ct = message.content.content_type

            if (resultNodeIds.has(node.id) && message.author.role !== 'user') {
                if (hasThinkingContent(thinking)) {
                    const saveToId = targetNodeId ?? node.id
                    const target = resultNodes.find(n => n.id === saveToId)
                    if (target) target.thinking = thinking
                }
                targetNodeId = node.id
                thinking = { thoughts: [] }
            }
            else if (ct === 'reasoning_recap') {
                const duration = message.metadata?.finished_duration_sec
                if (typeof duration === 'number') {
                    thinking.durationSeconds = duration
                }
                else {
                    const match = message.content.content.match(/(\d+)/)
                    if (match) thinking.durationSeconds = Number.parseInt(match[1])
                }
            }
            else if (ct === 'thoughts') {
                for (const thought of message.content.thoughts) {
                    if (thought.content || thought.summary) {
                        thinking.thoughts.unshift({
                            summary: thought.summary,
                            content: thought.content,
                        })
                    }
                }
            }
            else if (message.metadata?.reasoning_title) {
                if (!thinking.activities) thinking.activities = []
                const title = message.metadata.reasoning_title
                if (!thinking.activities.includes(title)) {
                    thinking.activities.unshift(title)
                }
            }
            else if (message.author.role === 'user' && !message.metadata?.is_visually_hidden_from_conversation) {
                if (targetNodeId && hasThinkingContent(thinking)) {
                    const target = resultNodes.find(n => n.id === targetNodeId)
                    if (target) target.thinking = thinking
                }
                targetNodeId = null
                thinking = { thoughts: [] }
            }
        }

        currentNodeId = node.parent
    }

    if (targetNodeId && hasThinkingContent(thinking)) {
        const target = resultNodes.find(n => n.id === targetNodeId)
        if (target) target.thinking = thinking
    }
}
