// Adapted from Rowboat project-organization.tsx and project-org-map.tsx (Apache-2.0).
// 2026-12-17: render Mariana's project hierarchy without the Electron/Spaces hooks.
import { useMemo, useState, type ReactNode } from 'react'
import {
    ArrowLeft, ArrowUpRight, Bot, ChevronDown, ChevronRight, Folder, GitBranch, Library,
    MessageSquare, Network, Plus, Search, UserRound, UserRoundPlus, UsersRound,
} from 'lucide-react'
import { engines, memberScope, skillNames, stages, taskPriority, type AgentProfile, type Project, type Group, type Member, type Task } from './model'
import { engineLabel, Subteam } from './Subteam'
import { AgentResources } from './AgentResources'
import { stepState } from './useProgress'
import { PaneHandle } from './PaneHandle'

type Props = {
    project: Project
    profiles: AgentProfile[]
    groupId: string
    railToggle: ReactNode
    attention: ReactNode
    onGroup: (id: string) => void
    onCreateGroup: () => void
    onAdd: () => void
    onTask: () => void
    onSession: (id: string) => void
    onLead: (id: string) => void
    onLeave: (groupId: string, memberId: string, successorId?: string) => void
    onIntelligent?: (enabled: boolean) => void
    onArchive: (entire: boolean) => void
    onChat: (member: Member) => void
    onSkills: (id: string, skills: string[], profileRevision?: string) => void
}

type Seat = { groupId: string; memberId: string }
type Person = Pick<Member, 'id' | 'name'>
const viewer: Person = { id: '', name: '我' }

function labels(group: Group) {
    return group.parentId === null
        ? { node: '项目', lead: '项目助理', children: '工作组' }
        : { node: '组', lead: '组长', children: '子组' }
}

function organizationView(project: Project) {
    const members = new Map(project.members.map(m => [m.id, m]))
    const groups = new Map(project.groups.map(g => [g.id, g]))
    const children = new Map<string, Group[]>()
    const memberships = new Map<string, Group[]>()
    const running = new Map<string, number>()
    const awaiting = new Map<string, number>()
    const rosters = new Map<string, Person[]>()
    for (const group of project.groups) {
        if (group.parentId !== null) {
            const siblings = children.get(group.parentId) ?? []
            siblings.push(group)
            children.set(group.parentId, siblings)
        }
        const people = [viewer]
        for (const id of group.memberIds) {
            const member = members.get(id)
            if (member) people.push(member)
        }
        rosters.set(group.id, people)
        for (const person of people) {
            const owned = memberships.get(person.id) ?? []
            owned.push(group)
            memberships.set(person.id, owned)
        }
    }
    for (const task of project.tasks) {
        if (task.stage !== 'running' && task.stage !== 'pending') continue
        // A member with several assignments in one task counts only once.
        const counts = task.stage === 'running' ? running : awaiting
        const involved = task.stage === 'running' ? task.steps.filter(step => stepState(step) === 'running') : task.steps
        for (const id of new Set(involved.map(step => step.memberId))) {
            counts.set(id, (counts.get(id) ?? 0) + 1)
        }
    }
    return {
        members, groups,
        children: (id: string) => children.get(id) ?? [],
        memberships: (id: string) => memberships.get(id) ?? [],
        roster: (id: string) => rosters.get(id) ?? [],
        lead: (group: Group) => members.get(group.leadId ?? '')?.name ?? '未设置',
        count: (id: string) => running.get(id) ?? 0,
        waiting: (id: string) => awaiting.get(id) ?? 0,
    }
}

type View = ReturnType<typeof organizationView>

function leadLabel(group: Group, view: View) {
    const name = view.lead(group)
    const role = labels(group).lead
    return name === role ? name : role + ' · ' + name
}

function WorkCount({ count }: { count: number }) {
    return count > 0 ? <small className="project-org-work-count">{count} 项执行中</small> : null
}

function role(group: Group, memberId: string) {
    if (memberId === viewer.id) return '管理员'
    return memberId === group.leadId ? labels(group).lead : ''
}

function GroupCard({ group, view, seat, onOpen, onSelect }: {
    group: Group; view: View; seat?: Seat; onOpen: Props['onGroup']; onSelect: (seat: Seat) => void
}) {
    const [expanded, setExpanded] = useState(false)
    const { id, name } = group
    const members = view.roster(id)
    const working = members.filter(m => view.count(m.id)).length
    const children = view.children(id)
    const selected = seat && members.find(m => m.id === seat.memberId)
    const preview = members.slice(0, 4)
    if (selected && !preview.includes(selected)) preview[3] = selected
    const shown = expanded ? members : preview
    return <article className="project-org-group-card" data-affiliated={!!selected} aria-label={name + '成员卡片'}>
        <button type="button" className="project-org-group-link" aria-label={'进入' + name} onClick={() => onOpen(id)}>
            <span className="project-org-glyph" data-kind="group"><UsersRound aria-hidden /></span>
            <span><strong>{name}</strong>
                <small className="project-org-card-lead">{leadLabel(group, view)}</small>
                <small>{members.length} 位成员{children.length > 0 && ' · ' + children.length + ' 个子组'}
                    {working > 0 && <span className="project-org-work-count"> · {working} 人执行中</span>}</small></span>
            <ChevronRight aria-hidden />
        </button>
        <ul className="project-org-group-seats">{shown.map(m => {
            const Icon = m.id === viewer.id ? UserRound : Bot
            const badge = role(group, m.id)
            return <li key={m.id}><button type="button" aria-label={'查看' + name + '的' + m.name}
                aria-pressed={seat?.groupId === id && seat.memberId === m.id} data-affiliated={seat?.memberId === m.id}
                onClick={() => onSelect({ groupId: id, memberId: m.id })}>
                <Icon aria-hidden /><span>{m.name}</span><WorkCount count={view.count(m.id)} />
                {badge && <small>{badge}</small>}
            </button></li>
        })}</ul>
        {members.length > 4 && <button type="button" className="project-org-more" aria-expanded={expanded}
            aria-label={expanded ? '收起' + name + '成员' : '展开' + name + '全部成员'} onClick={() => setExpanded(!expanded)}>
            <ChevronDown aria-hidden />{expanded ? '收起成员' : '其余 ' + (members.length - 4) + ' 位成员'}</button>}
    </article>
}

function ProjectOrgMap({ current, view, tasks, seat, onGroup, onInspect, onAdd }: {
    tasks: Task[]
    current: Group; view: View; seat?: Seat; onGroup: Props['onGroup']; onInspect: (seat?: Seat) => void; onAdd: Props['onAdd']
}) {
    const [search, setSearch] = useState('')
    const root = current.parentId === null
    const GroupIcon = root ? Folder : UsersRound
    const text = labels(current)
    const children = view.children(current.id)
    const active = view.roster(current.id)
    const waiting = tasks.filter(task => taskPriority(task) === 0).length
    const working = tasks.filter(task => taskPriority(task) === 1).length
    const term = search.trim().toLocaleLowerCase()
    const searchable = active.length > 12
    const filtered = searchable && term ? active.filter(m => m.name.toLocaleLowerCase().includes(term)) : active
    return <div className="project-org-tree">
        <button type="button" className="project-org-root" aria-label={'查看' + current.name + '详情'} onClick={() => onInspect()}>
            <span className="project-org-glyph" data-kind={root ? 'project' : 'group'}><GroupIcon aria-hidden /></span>
            <span className="project-org-root-name"><strong>{current.name}</strong>
                <small className="project-org-card-lead">{leadLabel(current, view)}</small></span>
            {(waiting > 0 || working > 0) && <span className="project-org-live">
                {waiting > 0 && <small>{waiting} 项待处理</small>}
                {working > 0 && <small className="project-org-work-count">{working} 项进行中</small>}
            </span>}
            <ChevronRight aria-hidden />
        </button>
        <div className="project-org-branches">
            <section className="project-org-branch" aria-label="子组">
                <div className="project-org-branch-title"><h2>{text.children}</h2><small>{children.length}</small></div>
                {children.length > 0 ? <div className="project-org-group-grid">
                    {children.map(child => <GroupCard key={child.id} group={child} view={view}
                        seat={seat} onOpen={onGroup} onSelect={onInspect} />)}
                </div> : <p className="project-org-empty-group"><GitBranch aria-hidden />暂无{text.children}</p>}
            </section>
            <section className="project-org-branch" aria-label="组内成员">
                <div className="project-org-branch-title"><h2>{root ? '项目直属成员' : '当前成员'}</h2><small>{active.length}</small>
                    <button type="button" className="project-org-seat-add" onClick={onAdd}><Plus aria-hidden />添加岗位</button>
                </div>
                {searchable && <label className="project-org-member-search"><Search aria-hidden /><input aria-label="查找成员" placeholder="查找成员" value={search}
                    onChange={event => setSearch(event.target.value)} /></label>}
                <ul className="project-org-roster">{filtered.map(person => {
                    const member = view.members.get(person.id)
                    const names = root ? view.memberships(person.id).filter(g => g.parentId).map(g => g.name).join('、') : ''
                    const badge = role(current, person.id)
                    const description = names || member?.skills?.join('、') || (member ? engines[member.engine] : '')
                    const waiting = view.waiting(person.id)
                    return <li key={person.id}><button type="button" className="project-org-node" aria-label={'查看' + person.name}
                        aria-pressed={seat?.memberId === person.id && seat.groupId === current.id}
                        onClick={() => onInspect({ groupId: current.id, memberId: person.id })}>
                        <span className="project-org-person-icon" data-lead={person.id === current.leadId} aria-hidden>
                            {member ? Array.from(person.name)[0] : <UserRound />}
                        </span>
                        <span className="project-org-member-name">
                            <strong>{person.name}</strong>{description && <small title={description}>{description}</small>}
                            <WorkCount count={view.count(person.id)} />
                            {waiting > 0 && <small className="project-org-waiting">{waiting} 项待批准</small>}
                        </span>{badge && badge !== person.name && <small className="project-org-role">{badge}</small>}
                    </button></li>
                })}</ul>
                {searchable && term && !filtered.length && <p className="project-org-empty-search" role="status">没有匹配的成员</p>}
            </section>
        </div>
    </div>
}

function LeadPicker({ group, view, onLead }: { group: Group; view: View; onLead: Props['onLead'] }) {
    const [choice, setChoice] = useState<string>()
    const { lead } = labels(group)
    const agents = view.roster(group.id).filter(m => m.id !== viewer.id)
    return <section className="project-org-planner">
        <h3>{lead}</h3>
        {choice !== undefined ? <>
            <select aria-label={'选择' + lead} value={choice} onChange={event => setChoice(event.target.value)}>
                {agents.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <div>
                <button type="button" className="btn" data-slot="button" disabled={!choice || choice === group.leadId}
                    onClick={() => { onLead(choice); setChoice(undefined) }}>保存{lead}</button>
                <button type="button" onClick={() => setChoice(undefined)}>取消</button>
            </div>
        </> : <div><span>{view.lead(group)}</span>
            {agents.length > 0 && <button type="button" onClick={() => setChoice(group.leadId ?? agents[0]?.id)}>
                {group.leadId ? '更换' : '指定'}{lead}
            </button>}
        </div>}
    </section>
}

function WorkList({ tasks, view, onSession }: { tasks: Task[]; view: View; onSession: Props['onSession'] }) {
    if (!tasks.length) return null
    return <section className="project-seat-work">
        <h3>相关任务 <small>{tasks.length}</small></h3>
        {tasks.slice().sort((a, b) => taskPriority(a) - taskPriority(b) || b.createdAt.localeCompare(a.createdAt)).map(task =>
            <div key={task.id} className="project-seat-run">
                <button type="button" title={task.text} onClick={() => onSession(task.id)}>
                    <strong>{task.text.slice(0, 70)}{task.text.length > 70 && '…'}</strong>
                    <span><small data-stage={task.stage}>{stages[task.stage]}</small>{view.groups.get(task.groupId)?.name}<ChevronRight aria-hidden /></span>
                </button>
            </div>)}
    </section>
}

function OrganizationNode({ project, profiles, current, view, railToggle, attention, onGroup, onCreateGroup, onAdd, onTask, onSession, onLead,
    onSkills, onChat, onLeave, onArchive, onIntelligent }: Props & {
    current: Group; view: View
}) {
    const [seat, setSeat] = useState<Seat>()
    const [inspecting, setInspecting] = useState(false)
    const text = labels(current)
    const root = current.parentId === null
    const tasks = root ? project.tasks : project.tasks.filter(task => task.groupId === current.id)
    const path = [current]
    let parent = current.parentId
    while (parent) {
        const group = view.groups.get(parent)
        if (!group || path.includes(group)) break
        path.unshift(group)
        parent = group.parentId
    }

    function inspect(target?: Seat) {
        setSeat(target)
        setInspecting(true)
    }
    function openGroup(groupId: string) {
        if (groupId === current.id) {
            setSeat(undefined)
            setInspecting(false)
        } else onGroup(groupId)
    }
    const seatGroup = seat && view.groups.get(seat.groupId)
    const person = seat ? view.roster(seat.groupId).find(m => m.id === seat.memberId) : undefined
    const agent = person && view.members.get(person.id)
    const agentId = agent && (agent.agentId ?? memberScope(project.id, agent.id))
    const profile = agentId ? profiles.find(item => item.id === agentId) : undefined
    function leave() {
        if (!agent || !seatGroup) return
        const successor = seatGroup.leadId === agent.id
            ? seatGroup.memberIds.filter(id => id !== agent.id).map(id => view.members.get(id))[0] : undefined
        const transfer = successor ? '「' + successor.name + '」将接任' + labels(seatGroup).lead + '。' : ''
        const last = view.memberships(agent.id).length === 1
        const effect = last ? '这是该岗位在本项目的最后一处任职，移出后将解除项目关联。' : '在其他组的任职不变。'
        const local = last && !agent.agentId ? '此独立岗位的职责和能力将被删除。如需保留，请先到 Agent 库保存为共享档案。' : ''
        if (window.confirm('从「' + seatGroup.name + '」移出「' + agent.name + '」？' + transfer + effect + local +
            '已结束的任务仍保留交付记录。')) onLeave(seatGroup.id, agent.id, successor?.id)
    }
    const GroupIcon = root ? Folder : UsersRound
    return <section className="project-org" aria-label="项目组织">
        <header className="project-window-header project-org-heading">
            {railToggle}
            <div><Network aria-hidden /><h1>项目组织</h1></div>
            <nav aria-label="组织路径">{path.map((node, i) => <span key={node.id}>
                {i > 0 && <ChevronRight aria-hidden />}
                <button type="button" onClick={() => openGroup(node.id)} aria-current={node === current ? 'location' : undefined}>{node.name}</button>
            </span>)}</nav>
            <div className="project-org-heading-actions">
                {attention}
                <button className="btn" type="button" onClick={onCreateGroup}><Plus aria-hidden />新建{text.children}</button>
                <button className="btn primary" type="button" title={'在「' + current.name + '」开始任务'} onClick={onTask}>
                    从这里开始任务 <ArrowUpRight aria-hidden />
                </button>
            </div>
        </header>
        <div className="project-org-body" data-inspecting={inspecting}>
            <PaneHandle pane="inspector"/>
            <div className="project-org-canvas" role="region" aria-label={current.name + '组织图'}>
                <ProjectOrgMap current={current} view={view} tasks={tasks} seat={seat} onGroup={openGroup} onInspect={inspect} onAdd={onAdd} />
            </div>
            <aside key={JSON.stringify(seat)} className="project-org-details" aria-label="组织节点详情">
                <button type="button" className="project-org-back" onClick={() => setInspecting(false)}><ArrowLeft aria-hidden />返回组织图</button>
                {person && seatGroup ? <>
                    <div className="project-org-detail-title">{agent ? <Bot aria-hidden /> : <UserRound aria-hidden />}
                        <h2>{person.name}</h2></div>
                    <p className="project-org-detail-meta">{seatGroup.name} · {role(seatGroup, person.id) || '成员'}
                        {agent && ' · ' + engineLabel(agent)}</p>
                    {agent?.delegation && <Subteam record={{ delegation: agent.delegation }} />}
                    {profile && <section className="project-agent-summary" aria-label="Agent 档案">
                        <strong>Agent 档案 · {profile.name}</strong>
                        <small>{profile.chats.length} 个单聊 · {profile.members.length} 个项目</small>
                        {profile.members.filter(m => m.projectId !== project.id).map(m =>
                            <small key={m.projectId}>{m.projectName} · {m.name}</small>)}
                        {profile.shared && <p>职责、能力、技能和记忆在各处共用。单聊记录仅留在原会话。</p>}
                    </section>}
                    {agent && agentId && <div className="agent-quick-actions">
                        <button type="button" className="btn" onClick={() => onChat({ ...agent, agentId })}>
                            <MessageSquare size={15} aria-hidden />单独对话
                        </button>
                        <AgentResources scope={agentId} />
                        <button type="button" className="btn ghost" onClick={leave}>移出岗位</button>
                    </div>}
                    {agent && <form className="seat-skills" key={JSON.stringify(agent.skills)} onSubmit={event => {
                        event.preventDefault()
                        onSkills(agent.id, skillNames(String(new FormData(event.currentTarget).get('skills'))), profile?.revision)
                    }}>
                        <label>岗位能力<input name="skills" defaultValue={agent.skills?.join('、')} placeholder="编程、测试、文案" /></label>
                        <small>用逗号或顿号分隔。{profile?.shared ? '保存后会同步到使用此 Agent 的所有项目和单聊。' : '助理会在下次拟单时参考这些能力。'}</small>
                        <button className="btn" type="submit">保存能力</button>
                    </form>}
                    {agent?.instructions && <p className="project-org-instructions">{agent.instructions}</p>}
                    <section className="project-org-affiliations">
                        <h3>所属项目与工作组</h3>
                        <ul>{view.memberships(person.id).map(group => <li key={group.id}>
                            <button className="project-org-affiliation" type="button" data-joined="true" onClick={() => openGroup(group.id)}>
                                {group.parentId ? <UsersRound aria-hidden /> : <Folder aria-hidden />}
                                <span className="project-org-affiliation-name">{group.name}</span>
                                <small>{role(group, person.id)}</small><ChevronRight aria-hidden />
                            </button>
                        </li>)}</ul>
                    </section>
                    {agent && <WorkList view={view} onSession={onSession}
                        tasks={project.tasks.filter(task => task.steps.some(step => step.memberId === agent.id))} />}
                    <button type="button" className="btn" onClick={() => openGroup(seatGroup.id)}>
                        查看所属{labels(seatGroup).node} <ChevronRight aria-hidden />
                    </button>
                </> : <>
                    <div className="project-org-detail-title"><GroupIcon aria-hidden /><h2>{current.name}</h2></div>
                    <p className="project-org-detail-meta">{text.node} · {view.roster(current.id).length} 位成员</p>
                    <LeadPicker group={current} view={view} onLead={onLead} />
                    {root && onIntelligent && <label className="project-org-detail-meta">
                        <input type="checkbox" checked={!!project.intelligent} onChange={e => onIntelligent(e.target.checked)} />
                        智能派工试点 · 仅影响新方案
                    </label>}
                    <div className="project-org-actions">
                        <button type="button" className="btn" onClick={onAdd}><UserRoundPlus aria-hidden />{root ? '添加项目直属岗位' : '添加组内岗位'}</button>
                        {root && project.tasks.length > 0 && <button className="btn" type="button"
                            onClick={() => onArchive(false)}>归档已结束任务</button>}
                        {root && <button className="btn ghost" type="button" onClick={() => onArchive(true)}>归档项目</button>}
                    </div>
                    <WorkList tasks={tasks} view={view} onSession={onSession} />
                    {root && <section className="project-role-catalog">
                        <header><Library aria-hidden /><h3>可用职能</h3><small>{project.members.length}</small></header>
                        {project.members.length ? <ul>{project.members.map(member => {
                            const owner = view.memberships(member.id)[0]
                            return owner && <li key={member.id}>
                                <button type="button" onClick={() => inspect({ groupId: owner.id, memberId: member.id })}>
                                    <Bot aria-hidden /><span className="project-role-identity">{member.name}</span>
                                    <small>{engines[member.engine]}</small><ChevronRight aria-hidden />
                                </button>
                            </li>
                        })}</ul> : <p>项目尚未添加岗位。</p>}
                    </section>}
                </>}
            </aside>
        </div>
    </section>
}

export function Organization(props: Props) {
    const view = useMemo(() => organizationView(props.project), [props.project])
    const current = view.groups.get(props.groupId) ?? view.groups.get(props.project.id)
    return current ? <OrganizationNode key={current.id} {...props} current={current} view={view} /> : null
}
