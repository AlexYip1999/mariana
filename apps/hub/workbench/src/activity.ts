import type { Delegation, SubtaskEvent, SubtaskProgress } from './model'

export type ActivitySource = {
    supervisor: string
    order?: string
    record: SubtaskProgress & { delegation?: Delegation; nativeTeam?: boolean; goal?: string }
}

export type ActivityRow = {
    key: string
    at: string
    kind: SubtaskEvent['kind']
    order?: string
    from: string
    to?: string
    label: string
    detail?: string
    attempt?: number
}

export function eventLabel(event: SubtaskEvent) {
    const redo = event.attempt === 2
    switch (event.kind) {
        case 'planning': return '开始规划'
        case 'assigned': return redo ? '重新派工' : '已派工'
        case 'started': return redo ? '开始重做' : '开始执行'
        case 'reported': return redo ? '已提交修订' : '已提交反馈'
        case 'reviewing': return redo ? '开始复审' : '开始审核'
        case 'returned': return redo ? '复审未通过' : '退回重做'
        case 'accepted': return redo ? '复审通过' : '审核通过'
        case 'synthesizing': return '开始整理交付'
        case 'failed': return '执行失败'
        case 'cancelled': return '已取消'
        case 'rejected': return '拒绝交付'
    }
}

// Keep each order's reporting chain and revision state separate. The same
// profile can work under different supervisors in concurrent orders.
function orderRows({ supervisor, order, record }: ActivitySource, index: number) {
    const names = new Map([['', supervisor]])
    const parents = new Map<string, string>()
    const branch = [supervisor]
    for (const member of record.delegation?.members ?? []) {
        names.set(member.agentId, member.name)
        parents.set(member.agentId, branch[member.depth - 1])
        branch[member.depth] = member.name
    }
    const name = (id: string) => record.nativeTeam && /^native\/[a-f0-9]{12}$/.test(id)
        ? '原生子 Agent · ' + id.slice(7) : names.get(id) ?? '团队成员'
    const rework = new Set<string>()
    return (record.progress ?? []).map(event => {
        const { seq, ordinal, at, kind, agentId, attempt } = event
        const parent = parents.get(agentId) ?? supervisor
        const row: ActivityRow = {
            key: index + '/' + seq, at, kind, order, from: name(agentId), label: eventLabel(event), attempt,
        }
        if (kind === 'assigned' || kind === 'returned') {
            row.to = row.from
            row.from = parent
        }
        if (kind === 'assigned') {
            // The dispatcher emits assignments in dependency order. A rerun
            // only waits for those predecessors that are themselves revised.
            const after = event.after ?? []
            const changed = attempt === 2 ? after.filter(id => rework.has(id)) : []
            if (attempt === 2) rework.add(agentId)
            if (changed.length) row.label = '随前置重做'
            const dependency = changed.length ? '等待修订 · ' + changed.map(name).join('、')
                : after.length ? '依赖 · ' + after.map(name).join('、') : undefined
            row.detail = [event.goal, dependency].filter(Boolean).join(' · ') || undefined
        } else if (kind === 'returned') row.detail = event.feedback
        else if (kind === 'reported' && agentId) row.to = parent
        else if (kind === 'started' && !agentId) row.detail = record.goal
        return { row, ordinal }
    })
}

export function activityRows(sources: ActivitySource[]): ActivityRow[] {
    const entries = sources.flatMap(orderRows)
    // Legacy timelines have only ISO timestamps. The stable sort preserves
    // seat and local event order when several events share a millisecond.
    if (entries.every(e => e.ordinal !== undefined)) entries.sort((a, b) => a.ordinal! - b.ordinal!)
    else entries.sort((a, b) => a.row.at.localeCompare(b.row.at))
    return entries.map(entry => entry.row)
}
