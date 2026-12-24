import { readFileSync, renameSync, writeFileSync } from 'node:fs'

export function restoreBounds(saved, displays) {
    const primary = displays[0].workArea
    const { x, y, width, height } = saved ?? {}
    const previous = [x, y, width, height].every(Number.isSafeInteger) && width >= 860 && height >= 600
    const display = previous && displays.map(d => d.workArea).find(d =>
        x + width > d.x + 120 && x < d.x + d.width - 120 && y >= d.y && y < d.y + d.height - 60)
    if (!display) return { width: Math.min(primary.width, 1450), height: Math.min(primary.height, 910) }
    const w = Math.min(width, display.width), h = Math.min(height, display.height)
    return { width: w, height: h,
        x: Math.max(display.x, Math.min(x, display.x + display.width - w)),
        y: Math.max(display.y, Math.min(y, display.y + display.height - h)) }
}

export function settings(file) {
    let data = {}
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch { /* Start with defaults for a new profile or damaged settings. */ }
    return { data, save(patch) {
        Object.assign(data, patch)
        try {
            writeFileSync(file + '.new', JSON.stringify(data), { mode: 0o600 })
            renameSync(file + '.new', file)
            return true
        } catch { return false }
    } }
}

export function trustedPage(url, home) {
    try {
        const u = new URL(url)
        return u.origin === home && !u.username && !u.password && !u.search && u.pathname === '/'
    } catch { return false }
}

const working = stage => stage === 'running' || stage === 'planning'
export function summarize(snapshot) {
    const chats = snapshot.replies.filter(r => working(r.stage)).map(r => r.chatId)
    const projects = snapshot.tasks.filter(t => working(t.stage)).length
    return {
        online: snapshot.hostOnline, incomplete: snapshot.incomplete,
        sequential: snapshot.sequential, chats, projects,
        orders: snapshot.orders ?? [],
        missions: snapshot.tasks.filter(t => working(t.stage)),
        conversations: snapshot.replies.filter(r => working(r.stage)).map(r => ({ id: r.chatId, name: r.name })),
        active: projects + chats.length + snapshot.sequential,
        waiting: snapshot.tasks.filter(t => ['review', 'pending', 'clarification_required', 'waiting_human_review',
            'contract_ready', 'verification_error'].includes(t.stage)).length,
    }
}
