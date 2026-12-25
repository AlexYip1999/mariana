import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, GitFork, Hexagon, Network, Quote, Sparkles, UsersRound, X } from 'lucide-react'
import { memberScope } from './AgentResources'
import { engineLabel, hasAutonomy, recipients, subteamNotice } from './Subteam'
import { delegationNotice } from './NativeDelegation'
import { Flow, TaskPlan } from './Conversation'
import { TaskActivity } from './ActivityFeed'
import { MessageBody } from './MessageBody'
import { engines, stages, type Capabilities, type Group, type Project, type Task, type WorkflowChoice } from './model'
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
    function confirmRules() {
        const rules = task?.steps.filter(s => s.verifier?.hash &&
            (s.status === 'pending' || s.verification?.status === 'error')) ?? []
        if (!rules.length) return {}
        const lines = rules.map(s => s.id + ' · ' + s.verifier!.id + '@' + s.verifier!.version +
            ' · 最多 ' + s.verifier!.runs + ' 次 · 可读本岗产物及 ' +
            (s.inputs?.map(i => i.from + ' ' + i.fields.join('、')).join('，') || '无前置字段'))
        if (!window.confirm('确认使用以下本机隔离验收程序？仅允许纯计算。\n' + lines.join('\n'))) return null
        return { confirmVerifiers: true }
    }
    function plan(action: 'auto' | 'review' | 'revise' | 'continue', text: string) {
        const lead = project.members.find(m => m.id === group.leadId)
        const external = !!lead && lead.engine !== 'offline'
        if (external && !window.confirm('使用 ' + engineLabel(lead) + ' 拟单将发送任务、助理「' + lead.name +
            '」的职责和以下岗位的名称、组别、标识及能力。' +
            (action === 'continue' ? '发送已确认的公共契约，重新拟定下游方案。' :
                action === 'auto' ? '' : '另发送上一版方案和修改意见，不附带交付正文。') +
            (task?.stage === 'clarification_required' ? '\n' + task.text + '\n补充说明：' + text + '\n' : '') +
            (task?.sharedContract ? '\n公共契约：' + task.sharedContract.content + '\n' : '') +
            (lead.nativeTeam || lead.delegation ? '拟单时不调用子 Agent。' : '') +
            '可能产生模型费用。工单仍需批准才能执行。\n\n' + plannerDirectory(project, group))) return
        const fields = action === 'auto' ? { text } : { taskId: task?.id, revision: task?.revision, feedback: text, decision: 'rework' }
        save(action, { ...scope, ...fields, confirmPlanner: external, plannerId: lead?.id, plannerModel: lead?.model,
            ...(action === 'continue' && { contractDigest: task?.sharedContract?.digest }),
            ...(task?.schemaVersion === 2 || (!task && project.intelligent) ? { schemaVersion: 2 } : {}),
            plannerRevision: group.plannerRevision },
            external ? [resourceKey(lead.id)] : [])
    }
    function approve(roleSessionPin?: string) {
        if (!task) return
        const external = task.steps.filter(s => s.status === 'pending' && !s.reused && s.engine !== 'offline')
        const targets = [...new Set(external.map(s => engines[s.engine]))]
        const native = external.filter(s => s.nativeTeam)
        const configured = external.filter(s => !s.nativeTeam)
        if (targets.length && !window.confirm('将向 ' + targets.join('、') +
            ' 发送任务、对应岗位职责、分工、验收条件及依赖的交付内容，可能产生模型费用。' +
            (roleSessionPin ? '本次启用岗位会话复用，整理时可能重新提交本岗最近验收的完整交付。'
                : task.roleOffer ? '本次独立执行，不保留相关岗位的临时记忆。' : '') +
            (task.reworkScope ? '仅向返工目标发送其旧稿和本次意见。' : '') +
            (task.sharedContract ? '同时发送已列出的公共契约。' : '') +
            delegationNotice(native, models) + subteamNotice(configured) + '确认批准并开工？')) return
        const rules = confirmRules()
        if (!rules) return
        save('approve', { ...scope, ...rules, taskId: task.id, revision: task.revision, confirm: targets.length > 0,
            ...(roleSessionPin && { roleSessionPin }),
            ...(configured.some(hasAutonomy) && { confirmAutonomous: true }),
            ...(configured.some(s => s.delegation) && { confirmDelegation: true }),
            ...(native.length > 0 && { confirmNativeTeam: true }) },
            external.flatMap(step => recipients(step, resourceKey(step.memberId))))
    }
    function onCancel() {
        if (task && window.confirm('撤回此任务？已经执行的外部操作无法撤销。')) save('cancel', { ...scope, taskId: task.id, revision: task.revision })
    }
    function onNodeReview(stepId: string, decision: 'accept' | 'reject', feedback: string, retry = false) {
        if (!task) return
        const remainingExternal = decision === 'accept'
            ? task.steps.filter(s => s.status === 'pending' && s.engine !== 'offline') : []
        const targets = [...new Set(remainingExternal.map(s => engines[s.engine]))]
        const native = remainingExternal.filter(s => s.nativeTeam)
        const configured = remainingExternal.filter(s => !s.nativeTeam)
        if (targets.length && !window.confirm('审阅通过后将继续向 ' + targets.join('、') +
            ' 发送后续工单，可能产生模型费用。' +
            delegationNotice(native, models) + subteamNotice(configured) + '确认通过并继续执行？')) return
        const rules = decision === 'accept' ? confirmRules() : {}
        if (!rules) return
        save(retry ? 'recheck' : 'node_review', {
            ...scope, ...rules, taskId: task.id, stepId, decision, feedback,
            revision: task.revision, attemptId: task.steps.find(s => s.id === stepId)?.attemptId,
            ...(decision === 'accept' && {
                confirm: targets.length > 0,
                ...(configured.some(hasAutonomy) && { confirmAutonomous: true }),
                ...(configured.some(s => s.delegation) && { confirmDelegation: true }),
                ...(native.length > 0 && { confirmNativeTeam: true }),
            }),
        }, decision === 'accept' ? remainingExternal.flatMap(step => recipients(step, resourceKey(step.memberId))) : [])
    }
    function onReworkPartial(targetIds: string[], feedback: string) {
        if (!task || !targetIds.length) return
        save('rework_partial', { ...scope, taskId: task.id, revision: task.revision, targetIds, feedback })
    }
    return {
        onApprove: () => approve(), onSessionApprove: (pin: string) => approve(pin), onCancel, onNodeReview, onReworkPartial,
        onClearRoles: () => {
            if (task?.conversationId && window.confirm('清理本项目在这个主会话的所有岗位上下文？不删除任务、工作流和已保存的经验，也不会取消正在执行的任务。')) {
                save('role_clear', { ...scope, conversationId: task.conversationId, confirm: true })
            }
        },
        onContinue: () => plan('continue', ''),
        onRecheck: (id: string) => onNodeReview(id, 'accept', '', true),
        onRollback: (id: string, sourceTaskId: string) => task && save('rollback',
            { ...scope, taskId: task.id, revision: task.revision, targetIds: [id], sourceTaskId }),
        onAuto: (text: string, workflow?: WorkflowChoice) => workflow
            ? save('auto', { ...scope, text, workflow, schemaVersion: 2 }) : plan('auto', text),
        onSaveWorkflow: (fields: Record<string, unknown>) => task && save('workflow_save',
            { ...scope, ...fields, taskId: task.id, revision: task.revision, confirm: true }),
        onWorkflowState: (fields: Record<string, unknown>) => save('workflow_state', { ...scope, ...fields, confirm: true }),
        onRevise: (feedback: string) => plan('revise', feedback),
        onReview: (decision: 'accept' | 'rework', feedback: string) => decision === 'rework' ? plan('review', feedback)
            : save('review', { ...scope, taskId: task?.id, revision: task?.revision, decision, feedback }),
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
