const API_MAPPING: Record<string, string> = {
    'https://chat.openai.com': 'https://chat.openai.com/backend-api',
    'https://chatgpt.com': 'https://chatgpt.com/backend-api',
}

export const baseUrl = new URL(location.href).origin
export const apiUrl = API_MAPPING[baseUrl]

export const KEY_LANGUAGE = 'exporter:language'
export const KEY_FILENAME_FORMAT = 'exporter:filename_format'
export const KEY_TIMESTAMP_ENABLED = 'exporter:enable_timestamp'
export const KEY_TIMESTAMP_24H = 'exporter:timestamp_24h'
export const KEY_TIMESTAMP_MARKDOWN = 'exporter:timestamp_markdown'
export const KEY_TIMESTAMP_HTML = 'exporter:timestamp_html'
export const KEY_META_ENABLED = 'exporter:enable_meta'
export const KEY_META_LIST = 'exporter:meta_list'
export const KEY_THINKING_ENABLED = 'exporter:enable_thinking'
export const KEY_SOURCES_ENABLED = 'exporter:enable_sources'
export const KEY_EXPORT_ALL_LIMIT = 'exporter:export_all_limit'
export const KEY_EXPORT_CONCURRENCY = 'exporter:export_concurrency'
export const KEY_EMBED_IMAGES_BASE64 = 'exporter:embed_images_base64'
export const KEY_EXPORTED_UPDATE_TIMES = 'exporter:exported_update_times'

export const KEY_OAI_LOCALE = 'oai/apps/locale'

/**
 * Fixed batch size for both the per-conversation API fetch loop and each
 * generated download archive.  Not user-configurable—kept at 100 to stay
 * well within ChatGPT web-session rate limits.
 */
export const EXPORT_OPERATION_BATCH = 100

/**
 * How many conversation fetches run in parallel during a bulk export.
 *
 * The queue used to be strictly serial, which capped throughput at roughly two
 * conversations per second and made a large Team workspace take many minutes.
 * This is only a ceiling — `RequestQueue` halves its own parallelism on a 429
 * and rebuilds it slowly, so the effective rate settles wherever the account
 * actually allows.
 */
export const DEFAULT_EXPORT_CONCURRENCY = 5
export const MIN_EXPORT_CONCURRENCY = 1
export const MAX_EXPORT_CONCURRENCY = 12

/** Archive and delete mutate server state, so they stay deliberately tamer. */
export const MUTATION_CONCURRENCY = 3
