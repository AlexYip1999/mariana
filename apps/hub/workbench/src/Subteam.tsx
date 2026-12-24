import { CheckCircle2, ChevronDown, CornerDownRight, Network, RotateCcw } from 'lucide-react'
import { engines, shortAgentId, type Assignment, type Coordination, type Delegation, type Engine, type SubtaskProgress } from './model'
import { LiveSubtasks, NativeProgress, SubtaskHistory } from './SubtaskProgress'
import { useProgress } from './useProgress'
import './Subteam.css'

type Target = { name: string; engine: Engine; model?: string; delegation?: Delegation }

export function engineLabel({ engine, model }: Pick<Target, 'engine' | 'model'>) {
    return engines[engine] + (model ? ' · ' + model : '')
}

export function recipients(target: Target, root: string) {
    return [root, ...(target.delegation?.members ?? []).map(m => m.agentId)]
}

export function hasAutonomy(target: { delegation?: Delegation }) {
    return !!(target.delegation?.autonomous || target.delegation?.members.some(member => member.autonomous))
}

// Approvals describe the same immutable selection as the work order, even when
// someone has edited a shared profile since the order was proposed.
export function subteamNotice(targets: Target[], chat = false) {
    const custom = targets.filter(target => target.model || target.delegation)
    if (!custom.length) return ''
    const autonomous = custom.some(hasAutonomy)
    const mode = (enabled?: boolean) => enabled ? ' · 自主派工' : ''
    const branches = custom.map(target => [
        target.name.replace(/\s+/g, ' ') + ' · ' + engineLabel(target) + mode(target.delegation?.autonomous),
        ...(target.delegation?.members ?? []).map(member =>
            '  '.repeat(member.depth) + '↳ ' + member.name.replace(/\s+/g, ' ') + ' · ' + engineLabel(member) + mode(member.autonomous)),
    ].join('\n'))
    const count = targets.reduce((sum, target) => sum + (target.delegation?.members.length ?? 0), 0)
    const warning = autonomous ? '本次授权范围包括下列子团队。开启自主派工的主管会收到直属成员名称和能力标签，按目标选人或自行完成。' +
        '可并行或按依赖派工，前置报告会发给依赖它的成员。每位自主主管最多退回一次并复审，相关任务也会重做。同一目标下的拆单、执行和复审可能增加模型费用。\n'
        : '将额外调用 ' + count + ' 名子 Agent，可能增加费用。'
    const text = count ? warning +
        (chat ? '子 Agent 会收到本次消息，不附带上级私聊历史。' : '子 Agent 会收到本次工单内容和前置交付。') +
        '仅实际接单者使用各自另行授权的资料，报告交给直属上级汇总。\n' : ''
    return '\n\n' + text + branches.join('\n') + '\n\n'
}

// Approved dependencies are topologically ordered. Group by dependency
// depth to show what can run together without inferring wall-clock timings.
function waves(jobs: Assignment[]) {
    const level = new Map<string, number>()
    const rows: Assignment[][] = []
    for (const job of jobs) {
        const step = job.after.reduce((n, id) => Math.max(n, (level.get(id) ?? -1) + 1), 0)
        level.set(job.agentId, step)
        if (!rows[step]) rows[step] = []
        rows[step].push(job)
    }
    return rows
}

function DispatchDetails({ coordination, members }: {
    coordination: Coordination; members: Delegation['members']
}) {
    const names = new Map(members.map(m => [m.agentId, m.name]))
    const name = (id: string) => names.get(id) ?? '本轮主管'
    const total = coordination.decisions.flatMap(decision => decision.jobs)
    const redone = total.filter(job => job.attempts === 2).length
    return <details className="dispatch-details">
        <summary><ChevronDown size={14} aria-hidden />派工过程
            <span>{total.length} 项分工{redone > 0 && ' · ' + redone + ' 项重做'}</span>
        </summary>
        {coordination.decisions.map(({ owner, jobs }) => <div key={owner} className="dispatch-decision">
            <div className="dispatch-lead">{name(owner)}
                <span>{!jobs.length ? '自行完成' : jobs.some(job => job.feedback) ? '复审通过' : '审核通过'}</span>
            </div>
            {waves(jobs).map((wave, index) => <div key={index} className="dispatch-wave">
                <div>第 {index + 1} 步{wave.length > 1 ? ' · 并行 ' + wave.length + ' 项' : index > 0 ? ' · 串行' : ''}</div>
                <div className="dispatch-assignments">
                    {wave.map(job => <div key={job.agentId} className="dispatch-job">
                        <div className="dispatch-owner">{name(job.agentId)}
                            {job.attempts === 2 && <span><RotateCcw size={11} aria-hidden />{job.feedback ? '已重做' : '随前置重做'}</span>}
                        </div>
                        <div className="dispatch-goal">{job.goal}</div>
                        {!!job.after.length && <div className="dispatch-dependency">依赖 · {job.after.map(name).join('、')}</div>}
                        {job.feedback && <div className="dispatch-feedback">退回意见 · {job.feedback}</div>}
                    </div>)}
                </div>
            </div>)}
        </div>)}
    </details>
}

// Only the host's separate completion list may mark members as finished.
// Never infer execution from model output or from the current roster.
type RecordView = SubtaskProgress & {
    name?: string
    nativeTeam?: boolean
    memberId?: string
    model?: string; delegation?: Delegation; delegated?: string[]; coordination?: Coordination; status?: string
}

export function Subteam({ record, supervisor = record.name || '本轮主管', visible = true }: {
    record: RecordView; supervisor?: string; visible?: boolean
}) {
    const active = record.status === 'running' || record.status === 'pending'
    const events = useProgress(active && visible ? record.progressId : undefined, record.progress)
    const members = record.delegation?.members
    if (!members?.length) {
        const model = record.model && <div className="subteam-model">模型 · {record.model}</div>
        if (record.nativeTeam && (events?.length || (active && record.status === 'running' && record.progressId))) {
            return <>{model}<NativeProgress events={events ?? []} supervisor={supervisor} live={active} /></>
        }
        if (record.memberId && events?.length) return <div className="subteam-run order-progress">
            {model}<SubtaskHistory events={events} members={[]} supervisor={supervisor} live={active} />
        </div>
        return model || null
    }
    const stopped = active && events?.find(e => !e.agentId && (e.kind === 'failed' || e.kind === 'cancelled' || e.kind === 'rejected'))
    const live = active && !!events?.length && !stopped
    const simulated = members[0].engine === 'offline'
    const dynamic = hasAutonomy(record)
    const selected = new Set(record.delegated)
    const finished = (record.status === 'succeeded' || record.status === 'done') &&
        (dynamic ? !!record.coordination && !!record.delegated : selected.size === members.length && members.every(m => selected.has(m.agentId)))
    const label = !dynamic ? '子团队 · ' + members.length + ' 人'
        : !finished ? '自主派工 · 子团队 ' + members.length + ' 人'
        : selected.size ? '自主派工 · ' + selected.size + ' / ' + members.length + ' 人参与' : '自主派工 · 自行完成'
    const status = finished ? simulated ? '已模拟完成' : '已完成'
        : stopped ? stopped.kind === 'failed' ? '执行失败' : stopped.kind === 'rejected' ? '拒绝交付' : '已取消'
        : live || record.status === 'running' ? '协作中' : ''
    return <div className="subteam-run" role="group" aria-label="子团队协作">
        <div className="subteam-heading"><Network size={14} aria-hidden />
            {label}{record.model && ' · 主模型 ' + record.model}
            {status && <span data-complete={finished || undefined}>{status}</span>}
        </div>
        {dynamic && record.status === 'pending' && !record.progressId && <div>批准后按目标和能力选人。前置报告会交给依赖它的成员，主管可退回一次并复审。</div>}
        {live ? <LiveSubtasks events={events} members={members} supervisor={supervisor} />
        : members.map(member => <div key={member.agentId} className="subteam-row" data-depth={member.depth}>
            <CornerDownRight size={13} aria-hidden />
            <span title={shortAgentId(member.agentId)}>{member.name}{member.autonomous && ' · 自主派工'}
                {dynamic && !!member.skills?.length && <span className="dispatch-skills">{member.skills.join(' · ')}</span>}
            </span>
            <span>{engineLabel(member)}</span>
            {finished && (selected.has(member.agentId) ? <CheckCircle2 size={13} aria-label={status} />
                : <span className="dispatch-idle">未派工</span>)}
        </div>)}
        {finished && record.coordination && <DispatchDetails coordination={record.coordination} members={members} />}
        {!!events?.length && <SubtaskHistory events={events} members={members} supervisor={supervisor} live={live} />}
    </div>
}
