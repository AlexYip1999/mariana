import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { hubHeaders, hubRequest, type SubtaskEvent, type Task, type TeamEntry } from './model'

// One authenticated stream for every open view in this tab. A message and an
// order can share an Agent but never a progressId. Keep only active records.
type Listener = () => void
const channels = new Map<string, { listeners: Set<Listener>; events?: SubtaskEvent[] }>()
const sync = { chat: new Set<Listener>(), project: new Set<Listener>() }
let stream: AbortController | undefined
let connected = false
let timer: number | undefined

function refresh(scope: keyof typeof sync) {
    for (const listener of sync[scope]) listener()
}

const sequence = (events?: SubtaskEvent[]) => events?.at(-1)?.seq ?? 0
const kinds = new Set<SubtaskEvent['kind']>(['planning', 'assigned', 'started', 'reported', 'reviewing',
    'returned', 'accepted', 'synthesizing', 'failed', 'cancelled', 'rejected'])

// Ignore a damaged prefix as a whole. A later frame or poll can replace it.
function valid(events: SubtaskEvent[]): boolean {
    return Array.isArray(events) && events.length <= 112 && events.every((item, i) =>
        item?.seq === i + 1 && kinds.has(item.kind) && typeof item.agentId === 'string' &&
        typeof item.at === 'string' && Number.isFinite(Date.parse(item.at)) &&
        (item.ordinal === undefined || Number.isSafeInteger(item.ordinal) && item.ordinal > (events[i - 1]?.ordinal ?? 0)) &&
        (item.attempt === undefined || item.attempt === 1 || item.attempt === 2) &&
        (item.goal === undefined || typeof item.goal === 'string') &&
        (item.feedback === undefined || typeof item.feedback === 'string') &&
        (item.after === undefined || Array.isArray(item.after) && item.after.every(id => typeof id === 'string')))
}

function receive(id: string, events: SubtaskEvent[]) {
    const channel = channels.get(id)
    if (!channel || !Array.isArray(events) || events.length <= sequence(channel.events)) return
    // A frame is a complete snapshot. An older poll, replay or partial update
    // cannot remove events already visible in this turn.
    if (!valid(events)) return
    channel.events = events
    for (const listener of channel.listeners) listener()
}

function readFrame(line: string) {
    if (!line.trim()) return // heartbeat
    let frame
    try { frame = JSON.parse(line) } catch { return }
    if (typeof frame?.progressId === 'string') receive(frame.progressId, frame.progress)
    else if (frame?.sync === 'chat' || frame?.sync === 'project') refresh(frame.sync)
}

async function connect() {
    timer = undefined
    const controller = stream = new AbortController()
    const { signal } = controller
    // Hub emits a blank line every 15 s. Allow two missed beats and a
    // little jitter, including while waiting for the initial response.
    let watchdog: number | undefined
    function alive() {
        window.clearTimeout(watchdog)
        watchdog = window.setTimeout(() => controller.abort(), 35000)
    }
    try {
        alive()
        const response = await fetch('/progress', {
            method: 'POST', signal, headers: hubHeaders(), body: JSON.stringify({ op: 'progress', watch: true }),
        })
        if (signal.aborted || !response.ok || !response.body ||
            !response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) return
        // Orders that settled while disconnected no longer have an active
        // channel. Fetch their verified receipts through the original API.
        connected = true
        refresh('chat')
        refresh('project')
        alive()
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
        let tail = ''
        while (!signal.aborted) {
            const { done, value } = await reader.read()
            if (signal.aborted) return
            if (done) {
                readFrame(tail)
                return
            }
            const lines = (tail + value).split('\n')
            tail = lines.pop()!
            if (tail.length > 1024 * 1024) return
            if (lines.length) alive()
            for (const line of lines) readFrame(line)
        }
    } catch {
        // Chat and project polling remain authoritative while reconnecting.
    } finally {
        window.clearTimeout(watchdog)
        controller.abort()
        if (stream === controller) {
            connected = false
            stream = undefined
            if (channels.size) timer = window.setTimeout(connect, 1200)
        }
    }
}

function subscribe(id: string, listener: Listener) {
    if (!channels.has(id)) channels.set(id, { listeners: new Set() })
    const channel = channels.get(id)!
    channel.listeners.add(listener)
    if (!stream && timer === undefined) timer = window.setTimeout(connect, 0)
    return () => {
        channel.listeners.delete(listener)
        if (!channel.listeners.size) channels.delete(id)
        if (!channels.size) {
            window.clearTimeout(timer)
            timer = undefined
            connected = false
            stream?.abort()
            stream = undefined
        }
    }
}

// A sync frame is only an invalidation. Both stores use their normal list
// response for final status, delivery and receipts, including after reconnect.
// Listening for invalidations never opens or keeps a progress connection.
export function useProgressList<T>(scope: keyof typeof sync, active: boolean, tracking: boolean,
    accept: (value: T) => void, setError: (message: string) => void) {
    const generation = useRef(0)
    const reading = useRef(false)
    const saving = useRef(false)
    const dirty = useRef(false)
    const load = useCallback(async function read() {
        if (reading.current || saving.current) return
        dirty.current = false
        reading.current = true
        const version = generation.current
        try {
            const data = await hubRequest<T>(scope + '.list')
            if (version === generation.current) {
                accept(data)
                setError('')
            }
        } catch (cause) {
            const fallback = scope === 'chat' ? '本地服务暂时不可用。' : '暂时无法加载项目。'
            if (version === generation.current) setError(cause instanceof Error ? cause.message : fallback)
        } finally {
            reading.current = false
            if (dirty.current) void read()
        }
    }, [scope, accept, setError])
    const beginWrite = useCallback(() => {
        if (saving.current) return false
        saving.current = true
        generation.current++ // Invalidate any read started before this write.
        return true
    }, [])
    const endWrite = useCallback((refresh = false) => {
        saving.current = false
        if (refresh) dirty.current = true
        if (dirty.current) void load()
    }, [load])
    useEffect(() => {
        if (active && (scope === 'project' || !document.hidden)) void load()
    }, [active, scope, load])
    useEffect(() => {
        if (!active) return
        const reload = () => { if (!document.hidden) void load() }
        const interval = window.setInterval(reload, tracking ? 650 : 15000)
        window.addEventListener('focus', reload)
        // A batch can settle several seats together. Coalesce notifications
        // and retain a single trailing read if a request is already in flight.
        let pending: number | undefined
        const invalidate = () => {
            if (document.hidden || dirty.current) return
            dirty.current = true
            if (pending !== undefined) return
            pending = window.setTimeout(() => {
                pending = undefined
                if (dirty.current) void load()
            }, 16)
        }
        const detach = window.marianaDesktop?.onSync(changed => {
            if (changed === scope && !(tracking && connected)) invalidate()
        })
        if (tracking) {
            sync[scope].add(invalidate)
            // With no progress-capable host there will be no handshake.
            if (connected || !channels.size) invalidate()
        }
        return () => {
            detach?.()
            sync[scope].delete(invalidate)
            dirty.current = false
            window.clearTimeout(pending)
            window.clearInterval(interval)
            window.removeEventListener('focus', reload)
        }
    }, [scope, active, tracking, load])
    return { load, beginWrite, endWrite }
}

export function useProgress(id?: string, snapshot?: SubtaskEvent[]) {
    const watch = useCallback((listener: Listener) => id ? subscribe(id, listener) : () => {}, [id])
    const events = useSyncExternalStore(watch, () => id ? channels.get(id)?.events : undefined)
    useEffect(() => {
        if (id && snapshot) receive(id, snapshot)
    }, [id, snapshot])
    if (id && snapshot && !valid(snapshot)) return events
    return sequence(events) > sequence(snapshot) ? events : snapshot
}

const channelEvents = (id: string) => channels.get(id)?.events

// Only replace the affected steps. React reads a snapshot repeatedly and
// requires the same reference until an actual event advances the timeline.
function taskReader(task: Task, events: typeof channelEvents) {
    let view = task
    const invalid = new Set(task.steps.filter(step => step.progressId && step.progress && !valid(step.progress)))
    return () => {
        let steps = view.steps
        view.steps.forEach((step, index) => {
            if (!step.progressId) return
            const progress = events(step.progressId)
            if (!invalid.has(step) && sequence(progress) <= sequence(step.progress)) return
            if (steps === view.steps) steps = steps.slice()
            steps[index] = { ...step, progress }
        })
        if (steps !== view.steps) view = { ...view, steps }
        return view
    }
}

// The proposal and graph need the same stream as the open detail. Keep a
// stable subscription across polls and a cached, display-only snapshot.
export function useTaskProgress(task: Task) {
    const ids = task.steps.map(step => step.progressId).filter(Boolean).join('|')
    const watch = useCallback((listener: Listener) => {
        const stop = ids ? ids.split('|').map(id => subscribe(id, listener)) : []
        return () => stop.forEach(fn => fn())
    }, [ids])
    // A collapsed step may have only the overview subscribed. Keep the
    // newest poll for it even if an older replay arrives after reconnect.
    useEffect(() => {
        if (!ids) return
        for (const step of task.steps) {
            if (step.progressId && step.progress) receive(step.progressId, step.progress)
        }
    }, [ids, task])
    const read = useMemo(() => ids ? taskReader(task, channelEvents) : () => task, [task, ids])
    return useSyncExternalStore(watch, read)
}

export function teamProgressReader(entries: TeamEntry[], events = channelEvents) {
    let view = entries
    const readers = entries.flatMap(({ task }, index) => task.steps.some(s => s.progressId)
        ? [{ index, read: taskReader(task, events) }] : [])
    return () => {
        let next = view
        for (const { index, read } of readers) {
            const task = read()
            if (task === view[index].task) continue
            if (next === view) next = view.slice()
            next[index] = { ...view[index], task }
        }
        view = next
        return view
    }
}

// Reconcile channels in place: finishing a task or filtering a project must
// not drop an unrelated live order's cached frames or restart its connection.
export function useTeamProgress(entries: TeamEntry[]): TeamEntry[] {
    const subscriptions = useRef(new Map<string, () => void>())
    const notify = useRef<Listener | undefined>(undefined)
    const watch = useCallback((listener: Listener) => {
        notify.current = listener
        return () => { notify.current = undefined }
    }, [])
    useLayoutEffect(() => {
        const active = subscriptions.current
        return () => {
            for (const stop of active.values()) stop()
            active.clear()
        }
    }, [])
    useLayoutEffect(() => {
        const active = subscriptions.current
        const keep = new Set<string>()
        for (const { task } of entries) {
            for (const { progressId: id, progress } of task.steps) {
                if (!id) continue
                keep.add(id)
                if (!active.has(id)) active.set(id, subscribe(id, () => notify.current?.()))
                if (progress) receive(id, progress)
            }
        }
        for (const [id, stop] of active) {
            if (keep.has(id)) continue
            stop()
            active.delete(id)
        }
    }, [entries])
    const read = useMemo(() => teamProgressReader(entries), [entries])
    return useSyncExternalStore(watch, read)
}

// A report may arrive before a poll changes a pending seat. Completion
// still requires the original authenticated order result.
export function stepState(step: Task['steps'][number]) {
    if (step.status !== 'pending' && step.status !== 'running') return step.status
    const last = step.progress?.at(-1)
    if (!last) return step.status
    if (!last.agentId && (last.kind === 'failed' || last.kind === 'cancelled' ||
        last.kind === 'rejected' || last.kind === 'reported')) return last.kind
    return 'running'
}
