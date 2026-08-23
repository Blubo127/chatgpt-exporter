import EventEmitter from 'mitt'
import { RateLimitError } from '../api'
import { sleep } from './utils'

type RequestFn<T> = () => Promise<T>

/** Public shape callers pass to `add()` */
interface RequestObject<T> {
    name: string
    request: RequestFn<T>
}

/** Internal shape with per-item retry counters */
interface InternalRequestObject<T> extends RequestObject<T> {
    retries: number // general error retries
    rateRetries: number // 429-specific retries
    /** Submission order, so concurrent completion still yields a deterministic result array */
    index: number
}

export type RequestStatus = 'processing' | 'retrying' | 'rate_limited'

interface ProgressEvent {
    total: number
    completed: number
    currentName: string
    currentStatus: RequestStatus
    /** Seconds remaining in a rate-limit pause (only set when status === 'rate_limited') */
    rateLimitWaitSecs?: number
}

/** Max retries for generic (non-429) errors before skipping a single request */
const MAX_RETRIES = 5
/**
 * Base pause (ms) on a 429 when the API does not return a Retry-After header.
 * Doubles on each successive 429 within the same batch, up to MAX_429_PAUSE_MS.
 *
 * Lowered from a minute now that a 429 also halves the worker pool: the pause
 * used to be the only lever, so it had to be blunt. With the pool adapting, a
 * flat minute is mostly dead time — at the current throughput one such pause
 * costs several hundred conversations' worth of progress. A server-supplied
 * Retry-After still wins whenever it asks for longer.
 */
const DEFAULT_429_PAUSE_MS = 15_000
/**
 * Cap on the exponential backoff so our own pauses never exceed this long.
 * A server-provided Retry-After is honoured in full even beyond the cap.
 * The queue keeps retrying after every pause — there is no limit on the
 * number of pauses per batch.
 */
const MAX_429_PAUSE_MS = 5 * 60_000

/**
 * How many consecutive successes it takes to add one worker back after a 429
 * forced the pool to shrink. Additive-increase / multiplicative-decrease: back
 * off fast, recover slowly, so a rate-limited account settles at a sustainable
 * rate instead of oscillating between "too fast" and a 60s pause.
 */
const CONCURRENCY_RECOVERY_STREAK = 20
/** How long a parked worker waits before re-checking for work or headroom. */
const WORKER_IDLE_POLL_MS = 25

export class RequestQueue<T> {
    private eventEmitter = EventEmitter<{
        done: T[]
        progress: ProgressEvent
    } & Record<string, any[]>>()

    private queue: Array<InternalRequestObject<T>> = []
    /** Keyed by submission index so the emitted array does not depend on completion order. */
    private results = new Map<number, T>()
    private submitted = 0

    private status: 'IDLE' | 'IN_PROGRESS' | 'STOPPED' | 'COMPLETED' = 'IDLE'

    /** Upper bound on parallel requests; the effective value adapts below it. */
    private maxConcurrency: number
    /** Current effective parallelism, halved on every 429 and rebuilt slowly. */
    private activeConcurrency = 1
    private inFlight = 0
    private liveWorkers = 0
    private successStreak = 0

    private readonly backoffMultiplier = 2
    private backoff: number

    private total = 0
    private completed = 0

    /**
     * Timestamp (ms since epoch) until which the whole queue is frozen after
     * receiving a 429. Every worker waits out the remainder at the top of its
     * loop before making another request, so one 429 pauses the whole pool.
     */
    private pauseUntil = 0
    /**
     * Number of 429 pauses taken so far in this batch.
     * Drives the exponential backoff formula. Reset to 0 by clear() at the
     * start of each new batch so every batch gets a fresh backoff curve.
     */
    private batchPauses = 0

    /**
     * Identity of the current queue run. stop() and clear() bump it so a worker
     * suspended in an awaited sleep or request when the run was cancelled can
     * tell, once it resumes, that it is stale and must not touch queue state.
     */
    private runId = 0

    constructor(private minBackoff: number, private maxBackoff: number, concurrency = 1) {
        this.backoff = minBackoff
        this.maxConcurrency = Math.max(1, concurrency)
    }

    /**
     * Change the parallelism ceiling. Takes effect on the next scheduling tick,
     * so it is safe to call while a batch is running — extra workers spin up on
     * the next `start()`, and a lowered ceiling parks the surplus immediately.
     */
    setConcurrency(concurrency: number) {
        this.maxConcurrency = Math.max(1, concurrency)
        this.activeConcurrency = Math.min(this.activeConcurrency, this.maxConcurrency)
    }

    add(requestObject: RequestObject<T>) {
        this.queue.push({ ...requestObject, retries: 0, rateRetries: 0, index: this.submitted++ })
    }

    start() {
        if (this.status !== 'IDLE') return

        this.total = this.queue.length
        if (this.queue.length === 0) {
            this.status = 'IN_PROGRESS'
            this.done()
            return
        }

        this.status = 'IN_PROGRESS'
        const workers = Math.min(this.maxConcurrency, this.queue.length)
        this.activeConcurrency = workers
        this.liveWorkers = workers
        for (let i = 0; i < workers; i++) this.runWorker()
    }

    stop() {
        this.runId++
        const wasRunning = this.status === 'IN_PROGRESS'
        this.status = 'STOPPED'
        // Only a queue that was actually running reports back — an idle
        // queue emitting 'done' makes its listeners announce work (archive/
        // delete alerts) that never happened
        if (wasRunning) this.eventEmitter.emit('done', this.collectResults())
    }

    clear() {
        this.runId++
        this.queue = []
        this.results.clear()
        this.submitted = 0
        this.inFlight = 0
        this.liveWorkers = 0
        this.successStreak = 0
        this.activeConcurrency = 1
        this.status = 'IDLE'
        this.backoff = this.minBackoff
        this.pauseUntil = 0
        this.batchPauses = 0
        this.total = 0
        this.completed = 0
    }

    on(event: 'progress', fn: (progress: ProgressEvent) => void): () => void
    on(event: 'done', fn: (result: T[]) => void): () => void
    on(event: string, fn: (...args: any[]) => void): () => void {
        this.eventEmitter.on(event, fn)
        return () => this.eventEmitter.off(event, fn)
    }

    /** Owns one worker's lifetime and fires `done` when the last one retires. */
    private async runWorker() {
        const runId = this.runId
        try {
            await this.worker(runId)
        }
        finally {
            if (runId === this.runId) {
                this.liveWorkers--
                if (this.liveWorkers === 0 && this.status === 'IN_PROGRESS') this.done()
            }
        }
    }

    private async worker(runId: number) {
        while (true) {
            // Every loop may resume from an await after stop()/clear(); bail out
            // at each resume point if this run is stale.
            if (runId !== this.runId) return
            if (this.status === 'STOPPED' || this.status === 'COMPLETED') return

            // ── Global rate-limit pause ──────────────────────────────────────
            // Freezes every worker at once rather than per-item, so N queued
            // items don't each wait out their own 30s in turn.
            const remaining = this.pauseUntil - Date.now()
            if (remaining > 0) {
                await sleep(remaining)
                if (runId !== this.runId) return
                this.pauseUntil = 0
                continue
            }

            // Park the surplus when a 429 has shrunk the pool below the number
            // of workers that were spawned.
            if (this.inFlight >= this.activeConcurrency) {
                await sleep(WORKER_IDLE_POLL_MS)
                continue
            }

            const requestObject = this.queue.shift()
            if (!requestObject) {
                // Nothing queued — but a peer still in flight may put an item
                // back on a 429, so only retire once the whole pool is idle.
                if (this.inFlight === 0) return
                await sleep(WORKER_IDLE_POLL_MS)
                continue
            }

            await this.runOne(requestObject, runId)
        }
    }

    private async runOne(requestObject: InternalRequestObject<T>, runId: number) {
        const { name, request } = requestObject
        let waitMs = this.backoff

        this.inFlight++
        try {
            this.progress(name, 'processing')
            const result = await request()
            if (runId !== this.runId) return
            this.results.set(requestObject.index, result)
            this.completed++
            this.progress(name, 'processing')
            this.backoff = this.minBackoff // reset on success
            requestObject.retries = 0

            // Additive increase: rebuild the pool only after a sustained run of
            // clean responses.
            this.successStreak++
            if (this.successStreak >= CONCURRENCY_RECOVERY_STREAK && this.activeConcurrency < this.maxConcurrency) {
                this.activeConcurrency++
                this.successStreak = 0
            }
        }
        catch (error) {
            if (runId !== this.runId) return
            if (error instanceof RateLimitError) {
                // Put this item back — it will be retried after the pause clears
                this.queue.unshift(requestObject)
                waitMs = 0 // the pause is waited out at the top of the worker loop

                // Concurrent workers all hit the limit within milliseconds of each
                // other. Letting each one open its own pause made a single episode
                // cost one escalating backoff *per worker* — five workers turned a
                // 15s pause into nearly four minutes — and halved the pool five
                // times over. The first responder owns the window; the rest just
                // re-queue and wait it out with everyone else.
                if (this.pauseUntil > Date.now()) {
                    this.progress(name, 'rate_limited', Math.ceil((this.pauseUntil - Date.now()) / 1000))
                    return
                }

                this.batchPauses++
                // Multiplicative decrease: a 429 means the current parallelism is
                // above what the account tolerates, so halve it before resuming.
                this.activeConcurrency = Math.max(1, Math.floor(this.activeConcurrency / 2))
                this.successStreak = 0
                // Exponential backoff starting at DEFAULT_429_PAUSE_MS and
                // doubling each pause, capped at MAX_429_PAUSE_MS. A server
                // Retry-After always wins over the capped backoff — retrying
                // any sooner than it asks is a guaranteed 429. The queue never
                // aborts due to rate limiting — it keeps waiting until the
                // batch completes or the user clicks Cancel.
                const backoffMs = DEFAULT_429_PAUSE_MS * (2 ** (this.batchPauses - 1))
                const pauseMs = Math.max(error.retryAfterMs, Math.min(MAX_429_PAUSE_MS, backoffMs))
                this.pauseUntil = Date.now() + pauseMs
                this.progress(name, 'rate_limited', Math.round(pauseMs / 1000))
                console.warn(`[Exporter] Rate limited (429). Pausing ${Math.round(pauseMs / 1000)}s (pause #${this.batchPauses} this batch)`)
            }
            else {
                console.error(`[Exporter] "${name}" failed:`, error)
                requestObject.retries++
                if (requestObject.retries > MAX_RETRIES) {
                    console.warn(`[Exporter] "${name}" skipped after ${MAX_RETRIES} retries`)
                    // A skipped item still leaves the queue, so it has to count
                    // towards `completed` — otherwise the progress bar stalls
                    // short of the total for the rest of the batch.
                    this.completed++
                    this.progress(name, 'processing')
                    waitMs = 0 // skip — don't re-queue
                }
                else {
                    this.backoff = Math.min(this.backoff * this.backoffMultiplier, this.maxBackoff)
                    waitMs = this.backoff
                    this.progress(name, 'retrying')
                    this.queue.unshift(requestObject)
                }
            }
        }
        finally {
            this.inFlight--
        }

        // Spacing between this worker's own requests. With N workers the
        // effective gap between requests is roughly waitMs / N.
        await sleep(waitMs)
    }

    /** Submission order, so a concurrent run produces the same array a serial one would. */
    private collectResults(): T[] {
        return [...this.results.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, value]) => value)
    }

    private progress(name: string, status: RequestStatus, rateLimitWaitSecs?: number) {
        this.eventEmitter.emit('progress', {
            total: this.total,
            completed: this.completed,
            currentName: name,
            currentStatus: status,
            rateLimitWaitSecs,
        })
    }

    private done() {
        this.status = 'COMPLETED'
        this.eventEmitter.emit('done', this.collectResults())
    }
}
