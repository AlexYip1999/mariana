export const engines = {
    offline: '离线模拟', codex: 'Codex', 'claude-code': 'Claude Code', dsh: 'DSH',
}
export type Engine = keyof typeof engines
export type Capabilities = { acp: boolean; subteams?: boolean; autonomous?: boolean; nativeTeam?: boolean; nativeModels?: Partial<Record<Engine, string>> }
export const chatScope = (id: string) => 'chat/' + id + '/agent'
export const memberScope = (project: string, id: string) => 'member/' + project + '/' + id

export const shortAgentId = (scope: string) => scope.split('/')[scope.startsWith('member/') ? 2 : 1].slice(0, 8)

export type Delegation = {
    revision: string
    autonomous?: boolean
    members: {
        agentId: string; name: string; engine: Engine; model?: string; depth: number
        autonomous?: boolean; skills?: string[]
    }[]
}
export type Assignment = {
    agentId: string
    goal: string
    after: string[]
    attempts: 1 | 2
    feedback?: string
}
export type Coordination = {
    decisions: { owner: string; jobs: Assignment[] }[]
}
export type SubtaskEvent = {
    seq: number
    ordinal?: number
    at: string
    agentId: string
    kind: 'planning' | 'assigned' | 'started' | 'reported' | 'reviewing' | 'returned' | 'accepted' | 'synthesizing' | 'failed' | 'cancelled' | 'rejected'
    attempt?: 1 | 2
    goal?: string
    after?: string[]
    feedback?: string
}
export type SubtaskProgress = { progressId?: string; progress?: SubtaskEvent[] }
export type AgentProfile = {
    model?: string
    subteam?: string[]
    autonomous?: boolean
    parents?: { id: string; name: string }[]
    id: string
    name: string
    engine: Engine
    instructions: string
    skills: string[]
    nativeTeam?: boolean
    shared: boolean
    revision: string
    chats: { id: string; name: string }[]
    members: { projectId: string; memberId: string; projectName: string; name: string }[]
}

export type Member = {
    model?: string; delegation?: Delegation
    id: string; agentId?: string; name: string; engine: Engine; instructions: string; skills?: string[]; nativeTeam?: boolean
}
export type Group = {
    id: string; name: string; parentId: string | null; leadId: string | null; memberIds: string[]; plannerRevision?: string
}
export type Task = {
    conversationId?: string
    id: string
    groupId: string
    text: string
    createdAt: string
    leadName?: string
    revision?: string
    stale?: boolean
    mode?: 'auto' | 'manual'
    planner?: { name: string; engine: Engine; model?: string }
    events?: { type: string; text: string; at: string }[]
    parentId?: string
    nextId?: string
    feedback?: string
    reviewNote?: string
    stage: 'planning' | 'review' | 'pending' | 'running' | 'done' | 'withdrawn' | 'failed' | 'rejected'
    steps: (SubtaskProgress & {
        goal?: string
        id?: string
        groupId?: string
        after?: string[]
        acceptance?: string
        reason?: string
        result?: string
        error?: string
        memberId: string
        profileId?: string
        name: string
        engine: Engine
        nativeTeam?: boolean
        children?: string[]
        model?: string
        delegation?: Delegation
        delegated?: string[]
        coordination?: Coordination
        status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'rejected'
    })[]
    result: string
    error?: string
}
export type Project = { id: string; name: string; groups: Group[]; members: Member[]; tasks: Task[] }
export type TeamEntry = { project: Project; task: Task }
export type Archive = {
    id: string; name: string; projectId: string; at: string; kind: 'project' | 'tasks'; count: number
}
export function taskPriority(task: Task) {
    if (task.stage === 'pending' || task.stage === 'review') return 0
    if (task.stage === 'planning' || task.stage === 'running') return 1
    return 2
}
export const needsAttention = ({ task }: TeamEntry) => taskPriority(task) === 0
export const inProgress = ({ task }: TeamEntry) => taskPriority(task) === 1
export const stages: Record<Task['stage'], string> = {
    planning: '拟单中', pending: '待我批准', running: '执行中', review: '待我验收',
    done: '已完成', failed: '执行失败', rejected: '未通过', withdrawn: '已撤回',
}
export type Snapshot = {
    projects: Project[]
    saveError?: string
    archives?: Archive[]
    projectId?: string
    groupId?: string
    taskId?: string
    memberId?: string
    capabilities: Capabilities
}

export function hubHeaders() {
    return {
        'Content-Type': 'application/json',
        'X-Hub-Token': document.querySelector<HTMLMetaElement>('meta[name=hub-token]')!.content,
    }
}

export class HubError extends Error {
    constructor(message: string, readonly status: number) { super(message) }
}

export async function hubRequest<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch('/api', {
        method: 'POST', headers: hubHeaders(),
        body: JSON.stringify({ ...fields, op }),
    })
    const reply = await response.json()
    if (!reply.ok) throw new HubError(reply.error, response.status)
    return reply.data
}

export function request(action: string, fields?: Record<string, unknown>) {
    return hubRequest<Snapshot>('project.' + action, fields)
}

export function skillNames(value: string) {
    return [...new Set(value.split(/[,，、;；\n]/).map(item => item.trim()).filter(Boolean))]
}
