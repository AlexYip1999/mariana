import { hiveCells, hiveEvents, type Cell, type HiveEvent } from './HiveGraph'
import { memberScope, type TeamEntry } from './model'

type Role = { entry: TeamEntry; cell: Cell; lastAt: string }
export type HiveAgent = {
    id: string; name: string; phase: Cell['phase']; label: string; roles: Role[]
}
export type HiveInteraction = HiveEvent & { entry: TeamEntry; fromId: string; toId?: string }
export type HiveLink = { fromId: string; toId: string; count: number; last: HiveInteraction }
export type HiveNetwork = { agents: HiveAgent[]; links: HiveLink[]; events: HiveInteraction[] }

// A shared profile may be a project seat in one order and a delegate in
// another. Native child handles are anonymous and local to their own run.
function identity({ project, task }: TeamEntry, cell: Cell) {
    const step = task.steps[cell.orderIndex]
    if (!cell.agentId) {
        const member = project.members.find(m => m.id === step.memberId)
        return step.profileId ?? member?.agentId ?? memberScope(project.id, step.memberId)
    }
    if (step.nativeTeam) return [cell.agentId, project.id, task.id, cell.orderIndex].join('/')
    return cell.agentId
}

function priority({ entry, cell }: Role) {
    if (entry.task.stage !== 'running') return 3
    switch (cell.phase) {
        case 'rework': case 'running': return 0
        case 'coordinating': return 1
        case 'returned': case 'waiting': case 'reported': return 2
        default: return 3
    }
}

function compareRoles(a: Role, b: Role) {
    return priority(a) - priority(b) || b.lastAt.localeCompare(a.lastAt)
}

export function hiveNetwork(entries: TeamEntry[]): HiveNetwork {
    const profiles = new Map<string, Role[]>()
    const timeline: { at: string; row: HiveInteraction }[] = []
    for (const entry of entries) {
        const { project, task } = entry
        if (task.nextId || task.stage === 'pending' || task.stage === 'planning') continue
        const rows = hiveEvents(task)
        const cells = hiveCells(task, rows)
        const byNode = new Map(cells.map(cell => [cell.id, cell]))
        const ids = new Map(cells.map(cell => [cell.id, identity(entry, cell)]))
        const observed = new Map<string, string>()
        let at = ''
        for (const row of rows) {
            const cell = byNode.get(row.nodeId)
            if (!cell) continue
            const id = ids.get(cell.id)!
            // Only these receipts identify an actual exchange. Neither an
            // approved reporting chain nor a prerequisite implies a message.
            const outbound = row.kind === 'assigned' || row.kind === 'returned'
            const parent = cell.parent && (outbound || row.kind === 'reported') ? ids.get(cell.parent) : undefined
            if (outbound && !parent) continue
            const fromId = outbound ? parent! : id
            const toId = outbound ? id : parent
            // Ordinals are per run. Preserve their order across a clock
            // rollback while keeping the original timestamp for display.
            if (row.at > at) at = row.at
            observed.set(cell.id, at)
            if (parent) observed.set(cell.parent!, at)
            timeline.push({ at, row: { ...row, key: project.id + '/' + task.id + '/' + row.key, entry, fromId, toId } })
        }
        for (const cell of cells) {
            const step = task.steps[cell.orderIndex]
            const seen = observed.get(cell.id)
            // An old host may provide only an order status and verified
            // receipts. Cancellation alone can also mean never dispatched.
            if (!seen && !cell.observed &&
                (cell.agentId || step.status === 'pending' || step.status === 'cancelled')) continue
            // A partial history can contain a report to a supervisor without
            // the earlier assignment. The exchange proves participation only.
            if (seen && cell.agentId && !cell.observed) {
                cell.observed = true
                cell.label = '已参与'
            }
            const id = ids.get(cell.id)!
            const roles = profiles.get(id) ?? []
            roles.push({ entry, cell, lastAt: seen ?? task.createdAt })
            profiles.set(id, roles)
        }
    }

    const agents = Array.from(profiles, ([id, roles]) => {
        roles.sort(compareRoles)
        const { name, phase, label } = roles[0].cell
        return { id, name, phase, label, roles }
    }).sort((a, b) => compareRoles(a.roles[0], b.roles[0]))
    const events = timeline.sort((a, b) => a.at.localeCompare(b.at)).reverse().map(item => item.row)
    const links = new Map<string, HiveLink>()
    for (const event of events) {
        const { fromId, toId } = event
        if (!toId || toId === fromId) continue
        const key = JSON.stringify([fromId, toId])
        const link = links.get(key)
        if (link) link.count++
        else links.set(key, { fromId, toId, count: 1, last: event })
    }
    return { agents, links: [...links.values()], events }
}
