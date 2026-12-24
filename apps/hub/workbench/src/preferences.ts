import { useSyncExternalStore } from 'react'

const key = 'mariana.appearance.v1'
const layout = {
    folded: false, compactHive: false, summary: true, wide: false, split: 44,
    chat: 0, overview: 0, project: 0, inspector: 0, 'hive-list': 0, 'hive-info': 0,
}
const defaults = {
    ...layout,
    mode: 'system' as 'system' | 'light' | 'dark',
    accent: 'blue' as 'blue' | 'teal' | 'violet',
}
type Preferences = typeof defaults

function read(): Preferences {
    const value = { ...defaults }
    try {
        const saved = JSON.parse(localStorage.getItem(key) ?? '{}')
        if (!saved || typeof saved !== 'object') return value
        if (['system', 'dark', 'light'].includes(saved.mode)) value.mode = saved.mode
        if (['blue', 'teal', 'violet'].includes(saved.accent)) value.accent = saved.accent
        for (const field of ['folded', 'compactHive', 'summary', 'wide'] as const) {
            if (typeof saved[field] === 'boolean') value[field] = saved[field]
        }
        if (Number.isInteger(saved.split) && saved.split >= 30 && saved.split <= 70) value.split = saved.split
        for (const field of ['chat', 'overview', 'project', 'inspector', 'hive-list', 'hive-info'] as const) {
            if (Number.isInteger(saved[field]) && saved[field] >= 0 && saved[field] <= 600) value[field] = saved[field]
        }
    } catch { /* Malformed or unavailable storage falls back to defaults. */ }
    return value
}

let current = read()
const dark = matchMedia('(prefers-color-scheme: dark)')
function applyTheme() {
    const root = document.documentElement
    root.dataset.theme = current.mode === 'system' ? (dark.matches ? 'dark' : 'light') : current.mode
    root.dataset.accent = current.accent
}
applyTheme()
dark.addEventListener('change', applyTheme)

const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}
function publish(next: Preferences) {
    const changed = current.mode !== next.mode || current.accent !== next.accent
    current = next
    if (changed) applyTheme()
    for (const listener of listeners) listener()
}
window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) publish(read())
})

export function setPreferences(fields: Partial<Preferences>) {
    const next = { ...current, ...fields }
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* Keep changes for this window. */ }
    publish(next)
}

export function usePreference<K extends keyof Preferences>(field: K) {
    return useSyncExternalStore(subscribe, () => current[field])
}
export function resetLayout() { setPreferences(layout) }
