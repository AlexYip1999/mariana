// Adapted from Rowboat ProjectWorkbench (Apache-2.0). Project sessions and
// approval state come from the local Mariana host, without Spaces or Electron.
import { useEffect, useLayoutEffect, useState } from 'react'
import {
    Archive, Bell, ChevronDown, ChevronRight, Folder, FolderOpen, FolderPlus, MessageSquare,
    GitFork, Hexagon, Network, PanelLeft, X,
} from 'lucide-react'
import { stages, type AgentProfile, type Member, type Project, type Task } from './model'
import { Organization } from './Organization'
import { Conversation } from './Conversation'
import { WorkbenchDialog, type DialogKind } from './Dialogs'
import { ArchiveDialog } from './ArchiveDialog'
import { teamActions } from './TeamTurn'
import { PaneHandle } from './PaneHandle'
import type { ProjectStore } from './useProjects'

function origin(project: Project, groupId: string, task?: Task) {
    const group = project.groups.find(item => item.id === groupId)!
    const lead = task ? task.leadName : project.members.find(m => m.id === group.leadId)?.name
    const role = group.parentId ? '组长' : '项目助理'
    return <span className="project-window-session-origin">
        <span>{group.parentId ? '发起组' : '发起项目'} · {group.name}</span>
        {lead && <span>{lead === role ? lead : role + ' · ' + lead}</span>}
    </span>
}

function formatError(error: unknown) {
    return error instanceof Error ? error.message : '本地服务暂时不可用，请重试。'
}

interface WorkbenchProps {
    pin?: (projectId: string, groupId: string) => void
    resume?: (projectId: string, groupId: string) => void
    active: boolean
    route: string
    onRoute: (path: string) => void
    store: ProjectStore
    profiles: AgentProfile[]
    onConversation: (path: string) => void
    onChat: (member: Member) => void
}

export function Workbench({ resume, pin, active, route, onRoute, store, profiles, onConversation, onChat }: WorkbenchProps) {
    const { state, inbox, load, loadError, busy, mutate } = store
    const [rail, setRail] = useState(false)
    const [dialog, setDialog] = useState<DialogKind>()
    const [history, setHistory] = useState(false)
    const [error, setError] = useState('')
    const [projectId, groupId, session] = route.split('/')
    const projects = state?.projects ?? []
    const project = projects.find(p => p.id === projectId) ?? projects[0]
    const task = project?.tasks.find(t => t.id === session)
    const group = project?.groups.find(g => g.id === (task?.groupId ?? groupId)) ?? project?.groups[0]
    const draft = session === 'new' && group?.id === groupId && project?.id === projectId
    // Only an explicitly selected organization can change a draft's scope.
    // Never pin the fallback project shown after a deletion or a task deep link.
    const canPin = !!project && !!group && projectId === project.id && !session &&
        (!groupId || group.id === groupId)
    useLayoutEffect(() => {
        if (active && canPin && pin) pin(project.id, group.id)
    }, [pin, active, canPin, project?.id, group?.id])
    const pending = inbox.length
    const pendingByProject = new Map<string, number>()
    for (const { project } of inbox) pendingByProject.set(project.id, (pendingByProject.get(project.id) ?? 0) + 1)
    useEffect(() => {
        setDialog(undefined)
        setHistory(false)
        setRail(false)
        setError('')
    }, [route, active])

    function show(id: string, group = id, taskId = '') {
        onRoute(id + '/' + group + (taskId ? '/' + taskId : ''))
        setDialog(undefined)
        setRail(false)
        setError('')
    }
    function open(kind?: DialogKind) {
        setError('')
        setRail(false)
        setDialog(kind)
    }
    function select(row: Task) { show(project.id, row.groupId, row.id) }
    async function save(action: string, input: Record<string, unknown>, recipients: string[] = []) {
        setError('')
        const before = location.hash
        try {
            const result = await mutate(action, { projectId: project?.id, groupId: group?.id, ...input }, recipients)
            if (!result || before !== location.hash) return
            if (action === 'archive' || action === 'archiveTasks') {
                if (result.projectId) show(result.projectId)
                else onRoute('')
            } else if (result.projectId && result.groupId && action !== 'lead' && action !== 'add') {
                show(result.projectId, result.groupId, result.taskId)
            } else open()
        } catch (cause) {
            if (before === location.hash) setError(formatError(cause))
        }
    }
    const add = () => open('seat')
    const railToggle = <button className="project-window-rail-toggle" aria-label="打开项目侧栏"
        aria-expanded={rail} onClick={() => setRail(true)}><PanelLeft /></button>
    const attention = pending > 0 && <button className="project-window-organization-toggle project-window-attention-toggle"
        onClick={() => open('inbox')}><Bell aria-hidden/>待我处理<span className="project-window-attention-count">{pending}</span>
    </button>
    return <div className="project-window" data-sidebar={rail ? 'open' : 'closed'} data-stage={task?.stage}
        onKeyDown={event => { if (event.key === 'Escape') setRail(false) }}>
        <button className="project-window-scrim" aria-label="收起项目侧栏" onClick={() => setRail(false)} />
        <PaneHandle pane="project"/>
        <aside aria-label="项目与任务" className="project-window-sidebar">
            <div className="project-window-brand"><FolderOpen aria-hidden /><span>项目与任务</span>
                <button className="project-window-close-rail" aria-label="收起侧栏" onClick={() => setRail(false)}><X /></button>
            </div>
            <button className="project-window-create" onClick={() => open('project')} disabled={!state || busy}>
                <FolderPlus aria-hidden />新建项目
            </button>
            <nav aria-label="项目" className="project-window-projects">
                {projects.map(item => {
                    const active = item.id === project.id
                    const Chevron = active ? ChevronDown : ChevronRight
                    const waiting = pendingByProject.get(item.id) ?? 0
                    return <div key={item.id} className="project-window-group">
                        <button className="project-window-project" aria-expanded={active} onClick={() => show(item.id)}
                            title={item.name} aria-label={item.name}>
                            {active ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}<span>{item.name}</span>
                            {waiting > 0 && <small title={waiting + ' 项待处理'}>{waiting}</small>}
                            <Chevron aria-hidden />
                        </button>
                        {active && (draft || item.tasks.length > 0) && <div className="project-window-sessions">
                            {draft && <div className="project-window-draft"><MessageSquare aria-hidden />
                                <span className="project-window-session-label"><span>新任务</span>{origin(item, group.id)}</span>
                            </div>}
                            {item.tasks.map(row => <div key={row.id} className="project-window-session-row">
                                <button type="button" onClick={() => select(row)} className="project-window-session"
                                    aria-current={task?.id === row.id ? 'page' : undefined} title={row.text}
                                    aria-label={row.text + ' · ' + stages[row.stage]}>
                                    <span className="project-window-session-label"><span>{row.text}</span>
                                        <span className="project-window-session-detail">
                                            <small data-stage={row.stage}>{stages[row.stage]}</small>
                                            {origin(item, row.groupId, row)}
                                        </span>
                                    </span>
                                </button>
                            </div>)}
                        </div>}
                    </div>
                })}
            </nav>
            {!!state?.archives?.length && <button type="button" className="project-window-flows" onClick={() => {
                setRail(false)
                setHistory(true)
            }}><Archive size={16} aria-hidden />查看归档</button>}
            <a className="project-window-flows" href="#teams" title="管理按固定顺序交接的流程">
                <GitFork size={16} aria-hidden/>顺序流程
            </a>
        </aside>
        <main className="project-window-main">
            {resume && canPin && <div className="return-to-draft">
                <span>目标工作组　{project.name} · {group.parentId ? group.name : '整个项目'}</span>
                <button className="btn" disabled={busy} onClick={() => resume(project.id, group.id)}>回到原会话继续拟单</button>
            </div>}
            {(!project || draft || task) && <header className="project-window-header">
                {railToggle}
                <Folder aria-hidden /><span title={project?.name}>{project?.name ?? '项目'}</span>
                <div className="project-window-actions">
                    {task && <a href={'#hive/' + task.id} className="project-window-organization-toggle"><Hexagon/>查看协作</a>}
                    {task?.conversationId && <button className="project-window-organization-toggle"
                        onClick={() => onConversation(task.conversationId + '/' + task.id)}><MessageSquare />返回会话</button>}
                    {task?.parentId && <button className="project-window-organization-toggle"
                        onClick={() => show(project.id, task.groupId, task.parentId)}>上一版</button>}
                    {task?.nextId && <button className="project-window-organization-toggle"
                        onClick={() => show(project.id, task.groupId, task.nextId)}>下一版</button>}
                    {attention}
                    {(draft || task) && <button className="project-window-organization-toggle" onClick={() => show(project.id, group.id)}>
                        <Network aria-hidden/>项目组织
                    </button>}
                </div>
            </header>}
            <div className="project-window-content">
                {loadError && <div className="project-window-alert" role="alert">{loadError}<button onClick={load}>重新连接</button></div>}
                {!dialog && error && <div className="project-window-alert" role="alert">{error}<button onClick={() => setError('')}>关闭</button></div>}
                {!project ? <div className="project-window-empty">
                    <FolderOpen aria-hidden />
                    <h1>{state ? '创建你的第一个项目' : loadError ? '暂时无法加载项目' : '正在载入项目…'}</h1>
                    {state && <p>把 Agent 分到工作组，查看分工、审批方案和验收结果。</p>}
                    {state && <button className="btn primary" onClick={() => open('project')}>新建项目</button>}
                </div> : draft || task ?
                    <Conversation key={group.id + '/' + session} project={project} groupId={group.id} task={task}
                        busy={busy} onAdd={add} {...teamActions(project, group, task, save, state?.capabilities.nativeModels)} /> :
                    <Organization project={project} groupId={group.id} profiles={profiles} onChat={onChat} onGroup={id => show(project.id, id)}
                        railToggle={railToggle} attention={attention}
                        onIntelligent={state?.capabilities.verifiedBatch?.version === 1 || project.intelligent
                            ? enabled => void save('organization', { enabled }) : undefined}
                        onCreateGroup={() => open('group')} onAdd={add} onTask={() => show(project.id, group.id, 'new')}
                        onSkills={(memberId, skills, profileRevision) => void save('skills', { memberId, skills, profileRevision })}
                        onLeave={(groupId, memberId, successorId) => void save('leave', { groupId, memberId, successorId, confirm: true })}
                        onArchive={entire => {
                            const message = entire ? '归档整个项目并解除岗位关联？' : '归档本项目中已结束的任务及其所有版本？'
                            const local = entire && project.members.some(m => !m.agentId)
                                ? '独立岗位的职责和能力将被删除。如需保留，请先到 Agent 库保存为共享档案。' : ''
                            if (window.confirm('「' + project.name + '」' + message + local +
                                '归档后会从会话和项目列表移出，可在“查看归档”中只读查阅。')) {
                                void save(entire ? 'archive' : 'archiveTasks', { confirm: true })
                            }
                        }}
                        onSession={id => select(project.tasks.find(t => t.id === id)!)} onLead={memberId => void save('lead', { memberId })} />}
            </div>
        </main>
        {history && active && <ArchiveDialog entries={state?.archives ?? []} close={() => setHistory(false)} />}
        {dialog && <WorkbenchDialog kind={dialog} project={project} group={group} profiles={profiles} acp={!!state?.capabilities.acp}
            busy={busy} error={error} close={() => open()} save={save} inbox={inbox}
            openSession={({ project, task }) => show(project.id, task.groupId, task.id)} />}
    </div>
}
