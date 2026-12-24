import { activityRows, eventLabel, type ActivityRow } from './activity'
import { engines, type Task, type SubtaskEvent } from './model'

type Step = Task['steps'][number]
type Phase = 'waiting' | 'idle' | 'coordinating' | 'running' | 'returned' | 'rework' | 'reported' | 'finished' | 'failed'
export type HiveEvent = ActivityRow & { orderIndex: number; event: SubtaskEvent; nodeId: string }
export type Cell = {
    id: string; orderIndex: number; agentId: string; name: string; order: string; parent?: string; after: string[]
    engine?: string; goal?: string; feedback?: string; reworked: boolean
    phase: Phase; label: string; observed: boolean
}
const key = (i: number, id = '') => i + '/' + id
const orderName = (step: Step, i: number) => step.id || '工单 ' + (i + 1)

// Use the same receipt order as the conversation timeline. Identical Agent
// profiles under different orders have distinct jobs and progress streams.
export function hiveEvents(task: Task): HiveEvent[] {
    const events = new Map<string, { orderIndex: number; event: SubtaskEvent; nodeId: string }>()
    const sources = task.steps.map((record, i) => {
        for (const event of record.progress ?? []) {
            events.set(key(i, String(event.seq)), { orderIndex: i, event, nodeId: key(i, event.agentId) })
        }
        return { record, order: orderName(record, i), supervisor: record.name }
    })
    return activityRows(sources).map(row => ({ ...row, ...events.get(row.key)! }))
}

function activity(event: SubtaskEvent, delegated: boolean): [Phase, string] {
    if (delegated) return ['coordinating', '协调中']
    switch (event.kind) {
        case 'started': return event.attempt === 2 ? ['rework', '重做中'] : ['running', '执行中']
        case 'returned': return ['returned', eventLabel(event)]
        case 'assigned': return ['waiting', event.attempt === 2 ? '待重做' : '已派工']
        case 'planning': return ['coordinating', '规划中']
        case 'reviewing': return ['coordinating', event.attempt === 2 ? '复审中' : '审核中']
        case 'synthesizing': return ['coordinating', '整理交付']
        case 'reported': case 'accepted': return ['reported', eventLabel(event)]
        default: return ['failed', eventLabel(event)]
    }
}

function orderStatus(step: Step, task: Task, replay: boolean): [Phase, string] | undefined {
    if (replay) return
    switch (step.status) {
        case 'succeeded': return ['finished', step.engine === 'offline' ? '模拟交付' : '已交付']
        case 'waiting_review': return ['waiting', '待人工审阅']
        case 'failed': return ['failed', '执行失败']
        case 'rejected': return ['failed', '拒绝交付']
        case 'cancelled': return ['idle', '已取消']
        case 'pending':
            if (task.stage === 'pending') return ['waiting', '待批准']
            if (task.stage === 'withdrawn') return ['idle', '已撤回']
            if (task.stage === 'failed' || task.stage === 'rejected') return ['idle', '未执行']
    }
}

// Reconstruct only the current prefix. Neither verified receipts nor a later
// assignment, feedback or execution result may leak into an earlier frame.
export function hiveCells(task: Task, rows: HiveEvent[], replay = false): Cell[] {
    const cells: Cell[] = []
    const orders = new Map(task.steps.map((s, i) => [s.id, key(i)]))
    task.steps.forEach((step, i) => {
        const parent = new Map<string, string>()
        const branch = ['']
        const roster = (step.delegation?.members ?? []).map(member => {
            parent.set(member.agentId, branch[member.depth - 1])
            branch[member.depth] = member.agentId
            return { id: member.agentId, name: member.name, engine: engines[member.engine] }
        })
        const latest = new Map<string, SubtaskEvent>()
        const assigned = new Map<string, SubtaskEvent>()
        const feedback = new Map<string, string>()
        const dispatched = new Map<string, number>()
        for (const { orderIndex, event } of rows) {
            if (orderIndex !== i) continue
            const id = event.agentId
            latest.set(id, event)
            if (event.kind === 'assigned') {
                assigned.set(id, event)
                dispatched.set(parent.get(id) ?? '', event.seq)
            }
            if (event.feedback) feedback.set(id, event.feedback)
        }
        const receipts = new Set(!replay && step.status === 'succeeded'
            ? step.nativeTeam ? step.children?.map(id => 'native/' + id) : step.delegated : [])
        if (step.nativeTeam) {
            for (const id of new Set([...latest.keys(), ...receipts])) {
                if (!/^native\/[a-f0-9]{12}$/.test(id)) continue
                parent.set(id, '')
                roster.push({ id, name: '原生 · ' + id.slice(7, 13), engine: engines[step.engine] })
            }
        }
        const jobs = new Map((replay ? [] : step.coordination?.decisions.flatMap(d => d.jobs) ?? [])
            .map(job => [job.agentId, job]))
        const orderState = orderStatus(step, task, replay)
        const status = (id: string): [Phase, string] => {
            if (!id && orderState) return orderState
            if (receipts.has(id)) return ['finished', step.engine === 'offline' ? '模拟完成' : '已完成']
            const last = latest.get(id)
            if (last) {
                const current = activity(last, (dispatched.get(id) ?? 0) > last.seq)
                if (orderState && ['failed', 'idle'].includes(orderState[0]) &&
                    ['coordinating', 'running', 'rework', 'waiting'].includes(current[0])) return ['idle', '已中断']
                if (last.kind === 'assigned' && last.after?.some(input => latest.get(input)?.kind !== 'reported')) {
                    return ['waiting', last.attempt === 2 ? '等待前置重做' : '等待前置反馈']
                }
                return current
            }
            if (dispatched.has(id)) return orderState && ['failed', 'idle'].includes(orderState[0])
                ? ['idle', '已中断'] : ['coordinating', '协调中']
            if (id) return ['idle', orderState?.[0] === 'finished' ? '未派工' : '候选']
            if (!replay && step.status === 'running') return ['running', '执行中']
            return ['waiting', '待执行']
        }
        const [phase, label] = status('')
        const after = task.mode === 'auto' ? (step.after ?? []).map(id => orders.get(id)!).filter(Boolean)
            : i ? [key(i - 1)] : []
        const order = orderName(step, i)
        cells.push({ id: key(i), orderIndex: i, agentId: '', name: step.name, order, engine: engines[step.engine], goal: step.goal || task.text,
            observed: latest.has('') || dispatched.has('') || phase === 'finished', reworked: false, phase, label, after })
        for (const { id, name, engine } of roster) {
            const job = jobs.get(id)
            const assignment = assigned.get(id)
            const [phase, label] = status(id)
            cells.push({
                id: key(i, id), orderIndex: i, agentId: id, parent: key(i, parent.get(id)), after: (assignment?.after ?? job?.after ?? []).map(a => key(i, a)),
                name, engine, order, phase, label, observed: latest.has(id) || dispatched.has(id) || receipts.has(id),
                goal: assignment?.goal || job?.goal,
                feedback: feedback.get(id) || job?.feedback, reworked: assignment?.attempt === 2 || job?.attempts === 2,
            })
        }
    })
    return cells
}

// Reuse the original work order canvas without allowing its progress hooks
// or node details to pull future events/receipts into a historical frame.
export function replayTask(task: Task, rows: HiveEvent[]): Task {
    const steps = task.steps.map((step, index) => {
        // Project only the approved plan. Runtime receipt fields can evolve
        // independently and must never leak into an earlier frame.
        const { id, nodeId, memberId, profileId, groupId, name, engine, model, nativeTeam, delegation,
            goal, acceptance, reason, after, inputs, exports, verifier, humanGate, reused } = step
        const plan = { id, nodeId, memberId, profileId, groupId, name, engine, model, nativeTeam, delegation,
            goal, acceptance, reason, after, inputs, exports, verifier, humanGate, reused }
        const progress = rows.filter(row => row.orderIndex === index).map(row => row.event)
        const status: Step['status'] = progress.length ? 'running' : 'pending'
        return { ...plan, status, progress }
    })
    const { id, groupId, rootTaskId, planId, mode, planner, text, createdAt, parentId, strategy, rationale, reworkScope } = task
    return { id, groupId, rootTaskId, planId, mode, planner, text, createdAt, parentId, strategy, rationale, reworkScope,
        steps, result: '', stage: 'running', events: task.events?.filter(e => e.type === 'approved') }
}
