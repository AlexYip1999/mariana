import { useCallback, useMemo, useState } from 'react'
import { HubError, needsAttention, request, type Snapshot } from './model'
import { confirmResources } from './AgentResources'
import { useProgressList } from './useProgress'
import { feedbackKey, keepDraft, readDraft } from './drafts'
import { submission } from './submission'

export type ProjectStore = ReturnType<typeof useProjects>

const taskDecisions = new Set([
    'approve', 'cancel', 'revise', 'review', 'rework_partial', 'node_review', 'continue', 'rollback', 'recheck',
])

// Both the conversation and the organization pane use this one snapshot. A
// response to an older poll must never overwrite a newer approval or revision.
export function useProjects(refreshAgents: () => Promise<void>) {
    const [state, setState] = useState<Snapshot>()
    const [loadError, setLoadError] = useState('')
    const [busy, setBusy] = useState(false)
    const inbox = useMemo(() => state?.projects.flatMap(project =>
        project.tasks.map(task => ({ project, task })).filter(needsAttention)) ?? [], [state])
    const tracking = !!state?.projects.some(item => item.tasks.some(t => t.stage === 'running' || t.stage === 'planning'))
    const { load, beginWrite, endWrite } = useProgressList<Snapshot>('project', true, tracking, setState, setLoadError)

    const mutate = useCallback(async (action: string, input: Record<string, unknown>, recipients: string[] = []) => {
        if (!beginWrite()) return
        setBusy(true)
        const before = location.hash
        const decision = taskDecisions.has(action)
        const key = decision && typeof input.taskId === 'string' ? feedbackKey(input.taskId) : undefined
        const draft = key && readDraft(key)
        let refresh = false
        let attempt: Awaited<ReturnType<typeof submission>> | undefined
        try {
            if (recipients.length) {
                input = { ...input, ...await confirmResources(recipients, input.confirmAutonomous === true) }
            }
            if (action === 'auto' || action === 'propose') {
                const { projectId, groupId, conversationId, text, memberIds, goals } = input
                attempt = await submission('task', [action, projectId, groupId, conversationId ?? input.conversationDraft, text, memberIds, goals,
                    input.schemaVersion, ...(input.workflow ? [input.workflow] : [])])
            } else if (decision) {
                attempt = await submission('task', [action, input])
            }
            if (before !== location.hash) return
            const result = await request(action, attempt ? { ...input, requestId: attempt.requestId } : input)
            attempt?.acknowledge()
            // A recheck can return a valid snapshot while the verifier is still unavailable.
            const retryFailed = action === 'recheck' && result.projects.some(project => project.tasks.some(task =>
                task.id === input.taskId && (task.stage === 'verification_error' || task.stage === 'failed')))
            if (key && draft && !retryFailed && readDraft(key) === draft) keepDraft(key)
            setState(result)
            setLoadError('')
            if (['create', 'add', 'group', 'skills', 'leave', 'archive'].includes(action)) await refreshAgents()
            return result
        } catch (error) {
            // A conflict confirms that the old key is already spent (for
            // example, the original task has been archived). Never loop on it.
            if (error instanceof HubError && error.status === 409) attempt?.acknowledge()
            // Refresh the directory for the next explicit confirmation while
            // keeping the user's draft. Never resend a paid request here.
            refresh = !!attempt
            throw error
        } finally {
            endWrite(refresh)
            setBusy(false)
        }
    }, [beginWrite, endWrite, refreshAgents])

    return { state, inbox, load, loadError: state?.saveError || loadError, busy, mutate }
}
