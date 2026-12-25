export const engines = {
    offline: '离线模拟', codex: 'Codex', 'claude-code': 'Claude Code', dsh: 'DSH',
}
export type Engine = keyof typeof engines
export type Capabilities = {
    acp: boolean; subteams?: boolean; autonomous?: boolean; nativeTeam?: boolean
    nativeModels?: Partial<Record<Engine, string>>
    plannerAdapter?: { version: number; schemaVersions?: number[] }
    artifactChannel?: { version: number; maxArtifactBytes?: number }
    verifiedBatch?: { version: number }
    roleSessions?: { version: number; limit: number }
    segmentedBatch?: { version: number }
}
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
    delegation?: Delegation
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
export type Verification = {
    verifierId: string
    verifierVersion?: string
    status: 'passed' | 'failed' | 'timeout' | 'error' | 'waiting'
    summary?: string
    verifiedAt?: string
}
export type Workflow = {
    id: string; name: string; groupId: string; version: number; sourceTaskId: string
    active: boolean; stale: boolean; tags: string[]; parents: string[]
    steps: { id: string; memberId: string; name: string; module: string; goal: string
        acceptance: string; lesson: string; after: string[] }[]
}
export type WorkflowChoice = {
    mode: 'reuse' | 'derive' | 'compose'; id?: string; includeLessons: boolean; goals?: string[]
    nodes?: { workflowId: string; stepId: string; after: string[]; goal: string }[]
}
export type Task = {
    roleOffer?: { pin: string; sources: {
        id: string; name: string; taskId: string; stepId: string; turns: number; bytes: number; sleeping: boolean
    }[] }
    hasRoleMemory?: boolean
    canLearn?: boolean
    workflow?: { mode: WorkflowChoice['mode']; sources: Pick<Workflow, 'id' | 'name' | 'version'>[] }
    conversationId?: string
    id: string
    rootTaskId?: string
    planId?: string
    groupId: string
    text: string
    createdAt: string
    leadName?: string
    revision?: string
    stale?: boolean
    mode?: 'auto' | 'manual'
    schemaVersion?: 1 | 2
    strategy?: 'single_owner' | 'staged_dag' | 'contract_first' | 'parallel_contract' | 'clarification_required'
    rationale?: string
    questions?: string[]
    observations?: { phase: string; engine: string; order?: string; status: string; durationMs?: number | null; usage?: number | null;
        attemptId: string; requestedModel?: string; actualModel?: string; verification?: string }[]
    storage?: { projectUsed: number; globalUsed: number; projectLimit: number; globalLimit: number; projectWarning: boolean; globalWarning: boolean }
    clarification?: { questions: string[]; reason?: string }
    waitingReview?: string[]
    reworkScope?: { rerunIds: string[]; reusedIds: string[] }
    sharedContract?: { version?: string; digest?: string; content?: string }
    planner?: { name: string; engine: Engine; model?: string }
    events?: { type: string; text: string; at: string }[]
    parentId?: string
    nextId?: string
    feedback?: string
    reviewNote?: string
    stage: 'planning' | 'contract_ready' | 'verification_error' | 'clarification_required' | 'review' | 'waiting_human_review' | 'pending' | 'running' | 'done' | 'withdrawn' | 'failed' | 'rejected'
    steps: (SubtaskProgress & {
        module?: string
        roleRun?: { mode: 'fresh' | 'continue' | 'checkpoint'; turns: number }
        lesson?: string
        goal?: string
        id?: string
        nodeId?: string
        attemptId?: string
        artifactRef?: string
        artifactBytes?: number
        inputs?: { from: string; fields: string[] }[]
        exports?: { to: string; fields: string[] }[]
        verifier?: { id: string; version: string; hash?: string; runs?: number }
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
        humanGate?: boolean
        reused?: boolean
        verification?: Verification
        status: 'pending' | 'running' | 'waiting_review' | 'succeeded' | 'failed' | 'cancelled' | 'rejected'
    })[]
    result: string
    error?: string
}
export type Project = { intelligent?: boolean; workflows?: Workflow[]; id: string; name: string; groups: Group[]; members: Member[]; tasks: Task[] }
export type TeamEntry = { project: Project; task: Task }
export type Archive = {
    id: string; name: string; projectId: string; at: string; kind: 'project' | 'tasks'; count: number
}
export function taskPriority(task: Task) {
    if (task.stage === 'pending' || task.stage === 'review' ||
        task.stage === 'contract_ready' || task.stage === 'verification_error' ||
        task.stage === 'clarification_required' || task.stage === 'waiting_human_review') return 0
    if (task.stage === 'planning' || task.stage === 'running') return 1
    return 2
}
export const needsAttention = ({ task }: TeamEntry) => taskPriority(task) === 0
export const inProgress = ({ task }: TeamEntry) => taskPriority(task) === 1
export const stages: Record<Task['stage'], string> = {
    contract_ready: '契约已确认', verification_error: '待重新校验',
    planning: '拟单中', clarification_required: '待澄清', pending: '待我批准', running: '执行中',
    waiting_human_review: '待节点审阅', review: '待我验收',
    done: '已完成', failed: '执行失败', rejected: '未通过', withdrawn: '已撤回',
}
export type Snapshot = {
    conversationId?: string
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
