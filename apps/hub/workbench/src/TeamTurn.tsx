import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, GitFork, Hexagon, Network, Quote, Sparkles, UsersRound, X } from 'lucide-react'
import { memberScope } from './AgentResources'
import { engineLabel, hasAutonomy, recipients, subteamNotice } from './Subteam'
import { delegationNotice } from './NativeDelegation'
import { Flow, TaskPlan } from './Conversation'
import { TaskActivity } from './ActivityFeed'
import { MessageBody } from './MessageBody'
import { engines, stages, type Capabilities, type Group, type Project, type Task } from './model'
import './TeamTurn.css'

type Save = (action: string, input: Record<string, unknown>, recipients?: string[]) => void

function plannerDirectory(project: Project, group: Group) {
    const positions: string[] = []
    const members = new Map(project.members.map(m => [m.id, m]))
    function visit(node: Group) {
        for (const id of node.memberIds) {
            const seat = members.get(id)!
            const skills = seat.skills?.length ? '（' + seat.skills.join('、') + '）' : ''
            positions.push((node.name + ' · ' + seat.name + skills).replace(/\s+/g, ' '))
        }
        for (const child of project.groups) if (child.parentId === node.id) visit(child)
    }
    visit(group)
    return positions.join('\n')
}

// Bind every action to the task's own project and group. The composer may
// already be addressing a different group when an older proposal is approved.
export function teamActions(project: Project, group: Group, task: Task | undefined, save: Save, models?: Capabilities['nativeModels']) {
    const resourceKey = (id: string) => project.members.find(member => member.id === id)?.agentId ?? memberScope(project.id, id)
    const scope = { projectId: project.id, groupId: group.id }
    function plan(action: 'auto' | 'review' | 'revise', text: string) {
        const lead = project.members.find(m => m.id === group.leadId)
        const external = !!lead && lead.engine !== 'offline'
        if (external && !window.confirm('使用 ' + engineLabel(lead) + ' 拟单将发送任务、助理「' + lead.name +
            '」的职责和以下岗位的名称、组别、标识及能力。' +
            (action === 'auto' ? '' : '另发送上一版方案和修改意见，不附带交付正文。') +
            (lead.nativeTeam || lead.delegation ? '拟单时不调用子 Agent。' : '') +
            '可能产生模型费用。工单仍需批准才能执行。\n\n' + plannerDirectory(project, group))) return
        const fields = action === 'auto' ? { text } : { taskId: task?.id, feedback: text, decision: 'rework' }
        save(action, { ...scope, ...fields, confirmPlanner: external, plannerId: lead?.id, plannerModel: lead?.model,
            plannerRevision: group.plannerRevision },
            external ? [resourceKey(lead.id)] : [])
    }
    function onApprove() {
        if (!task) return
        const external = task.steps.filter(s => s.engine !== 'offline')
        const targets = [...new Set(external.map(s => engines[s.engine]))]
        const native = external.filter(s => s.nativeTeam)
        const configured = external.filter(s => !s.nativeTeam)
        if (targets.length && !window.confirm('将向 ' + targets.join('、') +
            ' 发送任务、对应岗位职责、分工、验收条件及依赖的交付内容，可能产生模型费用。' +
            delegationNotice(native, models) + subteamNotice(configured) + '确认批准并开工？')) return
        save('approve', { ...scope, taskId: task.id, revision: task.revision, confirm: targets.length > 0,
            ...(configured.some(hasAutonomy) && { confirmAutonomous: true }),
            ...(configured.some(s => s.delegation) && { confirmDelegation: true }),
            ...(native.length > 0 && { confirmNativeTeam: true }) },
            external.flatMap(step => recipients(step, resourceKey(step.memberId))))
    }
    function onCancel() {
        if (task && window.confirm('撤回此任务？已经执行的外部操作无法撤销。')) save('cancel', { ...scope, taskId: task.id })
    }
    return {
        onApprove, onCancel,
        onAuto: (text: string) => plan('auto', text),
        onRevise: (feedback: string) => plan('revise', feedback),
        onReview: (decision: 'accept' | 'rework', feedback: string) => decision === 'rework' ? plan('review', feedback)
            : save('review', { ...scope, taskId: task?.id, decision, feedback }),
        onPropose: (text: string, memberIds: string[], goals: string[]) => save('propose', { ...scope, text, memberIds, goals }),
    }
}

function FlowDialog({ project, group, task, close }: { project: Project; group: Group; task: Task; close: () => void }) {
    const ref = useRef<HTMLDialogElement>(null)
    useLayoutEffect(() => {
        const dialog = ref.current!
        dialog.showModal()
        return () => dialog.close()
    }, [])
    return <dialog className="team-flow" ref={ref} aria-label="任务流程" onCancel={close}>
        <button type="button" aria-label="关闭流程" onClick={close}><X size={17}/></button>
        <Flow project={project} group={group} task={task} />
    </dialog>
}

type Props = {
    project: Project
    task: Task
    focus?: number
    active: boolean
    busy: boolean
    save: Save
    nativeModels?: Capabilities['nativeModels']
    onQuote: (text: string) => void
    onProject: () => void
}

export function TeamTurn({ project, task, focus, active, busy, save, nativeModels, onQuote, onProject }: Props) {
    const [flow, setFlow] = useState(false)
    const [open, setOpen] = useState<boolean>()
    useLayoutEffect(() => {
        setOpen(focus !== undefined ? true : undefined)
    }, [focus])
    useLayoutEffect(() => {
        if (!active) setFlow(false)
    }, [active])
    const expanded = open ?? !task.nextId
    const group = project.groups.find(g => g.id === task.groupId)
    if (!group) return <p role="alert">找不到发起任务的组织。</p>
    const owner = task.planner
    const origin = project.name + (group.parentId ? ' / ' + group.name : '')
    const engine = owner && owner.engine !== 'offline' ? engineLabel(owner) : '本机规则匹配'
    const time = new Date(task.createdAt)
    return <section className="team-turn org-theme" aria-label="团队任务" tabIndex={-1} data-task-id={task.id} data-stage={task.stage}>
        <div className="team-request">
            <header><strong>你</strong>{task.feedback ? '修改意见' : '团队任务'}
                <time dateTime={task.createdAt} title={time.toLocaleString('zh-CN')}>
                    {time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                </time>
            </header>
            <MessageBody text={task.feedback || task.text}/>
        </div>
        <header className="team-origin">
            <UsersRound aria-hidden size={17} /><strong title={origin}>{origin}</strong>
            <span role="status">{stages[task.stage]}{task.nextId && ' · 已有新版'}</span>
            <button type="button" aria-expanded={expanded} aria-label={expanded ? '收起任务' : '展开任务'}
                onClick={() => setOpen(!expanded)}><ChevronDown size={16}/></button>
        </header>
        <div className="team-actions">
            <span><Sparkles aria-hidden size={14} />
                {task.mode === 'auto' ? (owner?.name || task.leadName || '本地助理') + ' · ' + engine : '手动派工'}
            </span>
            <a href={'#hive/' + task.id}><Hexagon size={14}/>查看协作</a>
            <button type="button" onClick={() => setFlow(true)}><GitFork size={14}/>查看流程</button>
            <button type="button" onClick={onProject}><Network size={14}/>项目组织</button>
        </div>
        <div hidden={!expanded}>
            {task.feedback && <details className="team-goal"><summary>原任务</summary><p>{task.text}</p></details>}
            {task.steps.some(step => step.progressId || step.progress) &&
                <TaskActivity task={task} status={stages[task.stage]} active={active && expanded}/>}
            <TaskPlan project={project} task={task} busy={busy} inline {...teamActions(project, group, task, save, nativeModels)} />
        </div>
        {task.result && <button type="button" className="team-quote btn" disabled={busy} onClick={() => onQuote(task.result)}>
            <Quote size={14}/>引用到单聊
        </button>}
        {flow && <FlowDialog project={project} group={group} task={task} close={() => setFlow(false)} />}
    </section>
}
