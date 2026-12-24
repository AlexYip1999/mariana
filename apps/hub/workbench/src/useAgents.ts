import { useCallback, useEffect, useRef, useState } from 'react'
import { hubRequest, type AgentProfile } from './model'

type Directory = { profiles: AgentProfile[]; agentId?: string }
export type AgentDirectory = ReturnType<typeof useAgents>

// Do not put role instructions or memory content in browser storage.
export function useAgents() {
    const [profiles, setProfiles] = useState<AgentProfile[]>([])
    const [error, setError] = useState('')
    const version = useRef(0)
    const refresh = useCallback(async () => {
        const current = ++version.current
        try {
            const result = await hubRequest<Directory>('agent.list')
            if (current !== version.current) return
            setProfiles(result.profiles)
            setError('')
        } catch (cause) {
            if (current === version.current) setError(cause instanceof Error ? cause.message : '暂时无法读取 Agent 库。')
        }
    }, [])
    useEffect(() => {
        void refresh()
        const reload = () => { if (!document.hidden) void refresh() }
        window.addEventListener('focus', reload)
        const timer = window.setInterval(reload, 15000)
        return () => {
            window.removeEventListener('focus', reload)
            window.clearInterval(timer)
        }
    }, [refresh])
    const write = useCallback(async (action: 'create' | 'configure' | 'remove', input: Record<string, unknown>) => {
        const result = await hubRequest<Directory>('agent.' + action, input)
        version.current++
        setProfiles(result.profiles)
        setError('')
        return result.profiles.find(item => item.id === result.agentId)
    }, [])
    return { profiles, refresh, write, error }
}
