// A response can disappear after the Hub has accepted a write. Keep its key
// through retries and tab reloads, without storing the draft or credentials.
// A successful acknowledgement retires the key even for identical future text.
const pending = new Map<string, string>()
export async function submission(scope: 'task' | 'chat', intent: unknown) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(intent)))
    const key = 'mariana.' + scope + '.' + btoa(String.fromCharCode(...new Uint8Array(hash)))
    let requestId = pending.get(key)
    try { requestId ??= sessionStorage.getItem(key) ?? undefined } catch { /* Storage can be disabled. */ }
    requestId ??= crypto.randomUUID()
    pending.set(key, requestId)
    try { sessionStorage.setItem(key, requestId) } catch { /* Keep the in-memory key. */ }
    return { requestId, acknowledge() {
        if (pending.get(key) === requestId) pending.delete(key)
        try {
            if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key)
        } catch { /* No persistent storage. */ }
    } }
}
