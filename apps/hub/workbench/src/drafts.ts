import { useId, useLayoutEffect, useSyncExternalStore } from 'react'

// Per renderer only. Neither the main process nor local storage receives draft contents.
const drafts = new Map<string, unknown>()
let keys: string[] = []
export function useDraftKeys() {
    return useSyncExternalStore(subscribe, () => keys)
}
const observers = new Set<() => void>()
function subscribe(listener: () => void) {
    observers.add(listener)
    return () => { observers.delete(listener) }
}
export function useDraft<T>(key: string) {
    return useSyncExternalStore(subscribe, () => drafts.get(key) as T | undefined)
}
export function readDraft<T>(key: string) { return drafts.get(key) as T | undefined }
export function keepDraft(key: string, value?: unknown) {
    const dirty = drafts.size > 0
    if (value === undefined) {
        if (!drafts.delete(key)) return
    } else {
        if (drafts.get(key) === value) return
        drafts.set(key, value)
    }
    if (keys.length !== drafts.size) keys = Array.from(drafts.keys())
    if (dirty !== (drafts.size > 0)) window.marianaDesktop?.dirty(drafts.size > 0)
    observers.forEach(fn => fn())
}
export const feedbackKey = (id: string) => 'feedback/' + id
export function useWindowDraft(dirty: boolean) {
    const key = useId()
    useLayoutEffect(() => {
        if (!dirty) return
        keepDraft(key, true)
        return () => keepDraft(key)
    }, [dirty, key])
}
