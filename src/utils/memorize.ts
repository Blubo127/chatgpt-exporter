const generateKey = (args: any[]) => JSON.stringify(args)

export function memorize<T extends (...args: any[]) => any>(fn: T): T {
    const cache = new Map<string, any>()

    const memorized = (...args: Parameters<T>): ReturnType<T> => {
        const key = generateKey(args)
        if (cache.has(key)) {
            return cache.get(key)
        }
        const result = fn(...args)
        cache.set(key, result)

        // Never memoise a rejection. These wrap the session and account-check
        // calls that every API request depends on, so caching one transient
        // network failure turned it into a permanent one: every later request
        // re-awaited the same rejected promise and the exporter stayed dead
        // until the page was reloaded. Evict so the next caller retries.
        if (result instanceof Promise) {
            result.catch(() => {
                if (cache.get(key) === result) cache.delete(key)
            })
        }

        return result
    }

    return memorized as T
}
