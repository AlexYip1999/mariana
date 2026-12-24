import { useLayoutEffect, useRef, useState } from 'react'
import { Activity, ChevronDown } from 'lucide-react'
import { eventLabel } from './activity'
import { type Delegation, type SubtaskEvent, engines, shortAgentId } from './model'
import './SubtaskProgress.css'

type Events = { events: SubtaskEvent[]; members: Delegation['members']; supervisor: string }
type Names = Pick<Events, 'events' | 'supervisor'> & { members: { agentId: string; name: string }[] }
const clock = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })

function eventNames(members: Names['members'], supervisor: string) {
    const names = new Map(members.map(m => [m.agentId, m.name]))
    return (id: string) => id ? names.get(id) ?? '团队成员' : supervisor
}

export function SubtaskHistory({ events, members, supervisor, live }: Names & { live: boolean }) {
    const [open, setOpen] = useState(false)
    const name = eventNames(members, supervisor)
    const list = useRef<HTMLOListElement>(null)
    const follow = useRef(true)
    useLayoutEffect(() => {
        if (!open) follow.current = true
        if (live && open && list.current && follow.current) list.current.scrollTop = list.current.scrollHeight
    }, [live, open, events.length])
    return <details className="subtask-history" aria-label="子任务记录"
        onToggle={e => setOpen(e.currentTarget.open)}>
        <summary><ChevronDown size={14} aria-hidden />子任务记录<span>{events.length} 条</span></summary>
        {open && <ol ref={list} onScroll={({ currentTarget: el }) => {
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 12
        }}>{events.map(event => <li key={event.seq} data-kind={event.kind} data-seq={event.seq}>
            <time dateTime={event.at}>{clock.format(new Date(event.at))}</time>
            <div><b>{name(event.agentId)}</b> · {eventLabel(event)}
                {event.goal && <div>{event.goal}</div>}
                {!!event.after?.length && <div>依赖 · {event.after.map(name).join('、')}</div>}
                {event.feedback && <div className="dispatch-feedback">退回意见 · {event.feedback}</div>}
            </div>
        </li>)}</ol>}
    </details>
}

// Native children have no saved profile. Display only observed digests,
// never infer a second start from the requested team size or a model reply.
export function NativeProgress({ events, supervisor, live }: Pick<Events, 'events' | 'supervisor'> & { live: boolean }) {
    const latest: Latest = new Map()
    for (const event of events) {
        if (!event.agentId || /^native\/[a-f0-9]{12}$/.test(event.agentId)) latest.set(event.agentId, event)
    }
    const root = latest.get('')
    latest.delete('')
    const members = [...latest.keys()].map(agentId => ({ agentId, name: '原生子 Agent · ' + agentId.slice(7) }))
    const reports = [...latest.values()].filter(event => event.kind === 'reported').length
    const waiting = !members.length && (!root || root.kind === 'started')
    const stopped = root && ['failed', 'cancelled', 'rejected'].includes(root.kind)
    const stage = waiting ? '等待引擎上报子任务' : root && root.kind !== 'started'
        ? liveLabel(root, undefined, latest) : '原生协作中'
    return <div className="subteam-run native-progress" role="group" aria-label="原生协作进度">
        {live && <div className="subtask-live">
            <div className="subtask-overview" role="status">
                <Activity size={14} aria-hidden />
                <span>{supervisor} · {stage}</span>
                {!!members.length && <span>{reports} 名子 Agent 已反馈</span>}
            </div>
            {!stopped && members.map(({ agentId, name }) => {
                const event = latest.get(agentId)!
                return <div key={agentId} className="subtask-row subtask-line" data-agent-id={agentId} data-kind={event.kind}>
                    <b>{name}</b><span className="subtask-state">{liveLabel(event, undefined, latest)}</span>
                </div>
            })}
        </div>}
        {!!events.length && <SubtaskHistory events={events} members={members} supervisor={supervisor} live={live} />}
    </div>
}

type Latest = Map<string, SubtaskEvent>

function liveLabel(event: SubtaskEvent, assignment: SubtaskEvent | undefined, latest: Latest) {
    const redo = event.attempt === 2
    switch (event.kind) {
        case 'started': return redo ? '重做中' : '执行中'
        case 'planning': return '规划中'
        case 'reviewing': return redo ? '复审中' : '审核中'
        case 'synthesizing': return '整理交付中'
        case 'assigned':
            if (assignment?.after?.some(id => latest.get(id)?.kind !== 'reported')) return redo ? '等待前置重做' : '等待前置反馈'
            return redo ? '待重做' : '已派工'
        default: return eventLabel(event)
    }
}

export function LiveSubtasks({ events, members, supervisor }: Events) {
    const name = eventNames(members, supervisor)
    const latest: Latest = new Map()
    const assignments: Latest = new Map()
    const feedback = new Map<string, string>()
    // When a supervisor starts receiving reports, its last personal event
    // can still be 'planning'. Resolve child assignments against the roster.
    const parent = new Map<string, string>()
    let branch = ''
    for (const member of members) {
        parent.set(member.agentId, member.depth === 1 ? '' : branch)
        if (member.depth === 1) branch = member.agentId
    }
    const delegated = new Map<string, number>()
    for (const event of events) {
        latest.set(event.agentId, event)
        if (event.kind === 'assigned') {
            assignments.set(event.agentId, event)
            delegated.set(parent.get(event.agentId)!, event.seq)
        }
        if (event.feedback) feedback.set(event.agentId, event.feedback)
    }
    const label = (event: SubtaskEvent) => (delegated.get(event.agentId) ?? 0) > event.seq
        ? '已派工' : liveLabel(event, assignments.get(event.agentId), latest)
    const root = latest.get('')
    const running = [...latest.values()].filter(event => event.kind === 'started' &&
        (delegated.get(event.agentId) ?? 0) < event.seq).length
    const reports = [...latest.values()].filter(event => event.kind === 'reported').length
    return <div className="subtask-live" role="group" aria-label="子任务实时进度">
        <div className="subtask-overview" role="status">
            <Activity size={14} aria-hidden />
            <span>{supervisor} · {root ? label(root) : '按顺序派工'}</span>
            {running > 1 && <span>{running} 人并行执行</span>}
            {!!assignments.size && <span>{reports} / {assignments.size} 已反馈</span>}
        </div>
        {members.map(member => {
            const id = member.agentId
            const state = latest.get(id)
            const job = assignments.get(id)
            const model = engines[member.engine] + (member.model ? ' · ' + member.model : '')
            return <div className="subtask-row" key={id} data-depth={member.depth}
                data-agent-id={id} data-kind={state?.kind} data-attempt={job?.attempt}>
                <div className="subtask-line">
                    <b title={shortAgentId(id)}>{member.name}</b>
                    <span className="subtask-engine" title={model}>{model}</span>
                    <span className="subtask-state">{state ? label(state) : '未派工'}</span>
                </div>
                {job?.goal && <div className="subtask-goal" title={job.goal}>{job.goal}</div>}
                {!!job?.after?.length && <div>依赖 · {job.after.map(name).join('、')}</div>}
                {feedback.has(id) && <div className="dispatch-feedback">退回意见 · {feedback.get(id)}</div>}
            </div>
        })}
    </div>
}
