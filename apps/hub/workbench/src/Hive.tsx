import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import {
    Activity, ArrowUpRight, ChevronRight, CornerUpLeft, Folder, Hexagon,
    Network, Pause, Play, RotateCcw, UsersRound, X,
} from 'lucide-react'
import { inProgress, needsAttention, stages, type TeamEntry } from './model'
import type { ProjectStore } from './useProjects'
import { useTaskProgress } from './useProgress'
import { hiveCells, hiveEvents, replayTask, type Cell } from './HiveGraph'
import { usePreference, setPreferences } from './preferences'
import { Exercise } from './Exercise'
import { Flow } from './Conversation'
import { PaneHandle } from './PaneHandle'
import { HiveOverview } from './HiveOverview'
import './Hive.css'

type Actions = { onTask: (path: string) => void; onTeam: (path?: string) => void }
const clock = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
const priority = (entry: TeamEntry) => inProgress(entry) ? 0 : needsAttention(entry) ? 1 : 2
const executing = (cell: Cell) => cell.phase === 'running' || cell.phase === 'rework'

export function Hive({ store, active, onTeam, onTask, chosen, choose }: Actions & {
    store: ProjectStore; active: boolean; chosen: string; choose: (id: string, replace?: boolean) => void
}) {
    const folded = usePreference('compactHive')
    const [width, setWidth] = useState(window.innerWidth)
    const list = usePreference('hive-list') || 260
    const info = usePreference('hive-info') || 300
    const available = width - 78
    const narrow = available - Math.min(list, Math.max(220, available * .26))
        - Math.min(info, Math.max(260, available * .32)) < 710
    // Never take space back from a fitted map as the window grows. An automatic
    // collapse lasts for this visit only. Explicit folding is still a preference.
    const [autoFold, setAutoFold] = useState(false)
    const compact = narrow || folded || autoFold
    useLayoutEffect(() => {
        if (!active) setAutoFold(false)
        else if (narrow) setAutoFold(true)
    }, [active, narrow])
    useLayoutEffect(() => {
        const resize = () => setWidth(window.innerWidth)
        window.addEventListener('resize', resize)
        return () => window.removeEventListener('resize', resize)
    }, [])
    const [filter, setFilter] = useState('')
    const [agent, setAgent] = useState<string>()
    const [focus, setFocus] = useState<{ taskId: string; node?: string }>()
    const projects = active ? store.state?.projects : undefined
    const projectId = filter && projects?.some(p => p.id === filter &&
        (!chosen || chosen === 'all' || p.tasks.some(t => t.id === chosen))) ? filter : ''
    const entries = useMemo(() => (projects ?? []).filter(p => !projectId || p.id === projectId)
        .flatMap(project => project.tasks.map(task => ({ project, task })))
        .sort((a, b) => priority(a) - priority(b) || b.task.createdAt.localeCompare(a.task.createdAt)), [projects, projectId])
    const latest = useMemo(() => entries.filter(({ task }) => !task.nextId), [entries])
    const overview = !chosen || chosen === 'all'
    const current = overview ? undefined : entries.find(entry => entry.task.id === chosen)
    useLayoutEffect(() => {
        if (projects && (!chosen || chosen === 'all') && projectId !== filter) { setFilter(projectId); setAgent(undefined) }
        if (focus && (!active || chosen !== focus.taskId)) setFocus(undefined)
    }, [projects, projectId, filter, chosen, focus, active])
    if (!active) return null
    if (!projects || !projects.some(p => p.tasks.length)) {
        return <div className="hive-empty">
            <div aria-hidden><Hexagon/><Hexagon/><Hexagon/></div>
            <h1>全局协作</h1>
            {store.loadError ? <><p role="alert">{store.loadError}</p>
                <button className="btn" onClick={() => void store.load()}>重试</button></> :
                !projects ? <p role="status">正在读取项目…</p> : <>
                    <p>在项目中发起团队任务。开工后，参与的 Agent 和协作动态会显示在这里。</p>
                    <Exercise/>
                    <button className="btn primary" onClick={() => onTeam()}>组织管理<ArrowUpRight size={16}/></button>
                </>}
        </div>
    }
    return <div className="hive-view" data-compact={compact || undefined}>
        <aside className="hive-list" aria-label="协作任务">
            <h1><Hexagon size={20}/>Agent 协作
                {!narrow && <button className="hive-fold" aria-label={compact ? '展开任务列表' : '收起任务列表'}
                    title={compact ? '展开任务列表' : '收起任务列表'}
                    onClick={() => {
                        setAutoFold(false)
                        setPreferences({ compactHive: !compact })
                    }}><ChevronRight size={16}/></button>}
            </h1>
            <label>
                <Folder size={16}/>
                <select aria-label="筛选项目" value={projectId} onChange={e => {
                    setAgent(undefined)
                    setFilter(e.target.value)
                    choose('all')
                }}>
                    <option value="">全部项目</option>
                    {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
            </label>
            <button className="hive-all" aria-current={overview || undefined} onClick={() => choose('all')}>
                <Network size={16}/>全局协作
            </button>
            <h2>任务列表 <small>{entries.length}</small></h2>
            <nav>
                {entries.map(({ project, task }) => <button key={task.id} type="button" onClick={() => choose(task.id)}
                    aria-current={task.id === current?.task.id || undefined} title={task.text}>
                    <span data-stage={task.stage}>{stages[task.stage]}</span><small>{project.name}</small>
                    <strong>{task.feedback || task.text}</strong>
                </button>)}
            </nav>
            <select className="hive-task-picker" aria-label="选择任务" value={overview ? 'all' : current?.task.id || ''}
                onChange={e => choose(e.target.value)}>
                <option value="all">全局协作</option>
                {!current && !overview && <option value="" disabled>{chosen ? '选择其他任务' : '暂无任务'}</option>}
                {entries.map(({ task, project }) => <option key={task.id} value={task.id}>
                    {stages[task.stage]} · {project.name} · {task.feedback || task.text}
                </option>)}
            </select>
        </aside>
        {overview && latest.length ? <HiveOverview key={projectId} entries={latest} error={store.loadError}
            agent={agent} select={setAgent} choose={(taskId, node) => {
                setFocus({ taskId, node })
                choose(taskId)
            }}/> :
            current ? <Mission key={current.task.id} {...current} onTeam={onTeam} onTask={onTask} choose={choose}
            initialNode={focus?.taskId === current.task.id ? focus.node : undefined}
            error={store.loadError}/> : <div className="hive-empty">
            <p>{chosen && !overview ? '这项任务已归档或不存在，请选择其他任务。' : '当前项目还没有任务。'}</p>
            <button className="btn" onClick={() => onTeam(projectId)}>组织管理<ChevronRight size={16}/></button>
        </div>}
        <PaneHandle pane="hive-list"/>
        {(current || (overview && latest.length > 0)) && <PaneHandle pane="hive-info"/>}
    </div>
}

type Playback = { count: number; paused: boolean }
function Mission({ project, task: source, onTask, onTeam, choose, error, initialNode }: TeamEntry & Actions & {
    choose: (id: string) => void; error: string; initialNode?: string
}) {
    const task = useTaskProgress(source)
    const [pinned, pin] = useState(initialNode)
    const [replay, setReplay] = useState<Playback>()
    const events = useMemo(() => hiveEvents(task), [task])
    const rows = replay ? events.slice(0, replay.count) : events
    const last = rows.at(-1)
    const cells = hiveCells(task, rows, !!replay)
    const running = cells.filter(executing)
    const group = project.groups.find(g => g.id === task.groupId)
    const frame = replay ? replayTask(task, rows) : task
    const participants = cells.filter(c => c.agentId && c.observed)
    const selected = cells.find(cell => cell.id === pinned) ??
        cells.find(cell => cell.id === last?.nodeId) ?? running[0] ?? cells[0]
    const redone = cells.filter(cell => cell.reworked).length
    const live = task.stage === 'running' || task.stage === 'planning'
    const path = project.id + '/' + task.groupId
    function play(count: number, paused: boolean) {
        pin(undefined)
        setReplay({ count, paused })
    }
    useEffect(() => {
        if (!replay || replay.paused) return
        const timer = window.setTimeout(() => {
            pin(undefined)
            setReplay(replay.count >= events.length ? undefined : { count: replay.count + 1, paused: false })
        }, 1050)
        return () => window.clearTimeout(timer)
    }, [replay, events.length])
    function inspect(id: string) {
        pin(id)
        if (replay) setReplay({ ...replay, paused: true })
    }
    return <>
        <main className="hive-main">
            <header>
                <div>
                    <div className="hive-trail"><button onClick={() => onTeam(path)}>{project.name}</button>
                        <ChevronRight size={12}/>
                        {replay ? <span>历史回放</span> : <span data-stage={task.stage}>{stages[task.stage]}</span>}
                        <button onClick={() => choose('all')}>返回总览</button>
                        {task.parentId && <button onClick={() => choose(task.parentId!)}>上一版</button>}
                        {task.nextId && <button onClick={() => choose(task.nextId!)}>下一版</button>}
                    </div>
                    <h2 title={task.text}>{task.text}</h2>
                </div>
                <button type="button" className="btn" onClick={() => task.conversationId ?
                    onTask(task.conversationId + '/' + task.id) : onTeam(path + '/' + task.id)}>
                    {task.conversationId ? '返回会话' : '查看任务'}<ArrowUpRight size={15}/>
                </button>
            </header>
            {error && <p role="alert">{error}</p>}
            {task.feedback && <p className="hive-note"><CornerUpLeft size={15}/>修改要求 · {task.feedback}</p>}
            <div className="hive-summary">
                <span><UsersRound size={15}/>{task.steps.length} 张工单</span>
                <span><Activity size={15}/>{running.length} 个{running.length > 1 ? '并行' : ''}执行中</span>
                {redone > 0 && <span><RotateCcw size={14}/>{redone} 项重做</span>}
            </div>
            {selected && group ? <Flow task={frame} group={group} project={project}/> :
                <div className="hive-empty"><p>{task.stage === 'planning' ? '助理正在拟单…' : task.error || '当前版本没有工单。'}</p></div>}
            <footer className="hive-player">
                <div>
                    <strong>{replay ? '历史回放' : live ? '实时动态' : '执行记录'}</strong>
                    <small>{replay ? rows.length + ' / ' + events.length : events.length + ' 条'}</small>
                    {events.length > 0 && !live && <button onClick={() =>
                        play(!replay ? 1 : replay.paused && replay.count === events.length ? 1 : replay.count, !!replay && !replay.paused)}>
                        {replay && !replay.paused ? <><Pause size={14}/>暂停回放</> : <><Play size={14}/>{replay ? '继续回放' : '回放协作'}</>}
                    </button>}
                    {replay && <button onClick={() => { setReplay(undefined); pin(undefined) }}><X size={14}/>退出回放</button>}
                </div>
                {events.length > 0 && !live && <input aria-label="协作回放进度" type="range" min={1} max={events.length}
                    value={rows.length} onChange={event => play(Number(event.target.value), true)}/>}
                <p>{last ? <><time dateTime={last.at}>{clock.format(new Date(last.at))}</time>
                    {last.from}{last.to && ' → ' + last.to} · {last.label}</> :
                    task.stage === 'pending' ? '批准开工后，协作动态会在此更新。' : live ? '等待执行记录…' : '本次任务没有执行记录。'}</p>
            </footer>
        </main>
        <aside className="hive-info" aria-label="协作详情">
            {selected && <Inspector key={selected.id} cell={selected} cells={cells}
                follow={pinned ? () => pin(undefined) : undefined}/>}
            {participants.length > 0 && <div className="hive-participants" role="group" aria-label="参与协作的子任务">
                {participants.map(cell => <button key={cell.id} data-state={cell.phase} data-reworked={cell.reworked || undefined}
                    aria-pressed={cell.id === selected?.id} onClick={() => inspect(cell.id)} title={cell.order + ' · ' + cell.name}>
                    <strong>{cell.name}</strong><span>{cell.label}</span>
                </button>)}
            </div>}
            <h2><Activity size={16}/>协作动态 <small>{rows.length}</small></h2>
            {rows.length ? <ol className="hive-events">{rows.slice().reverse().map(row =>
                <li data-kind={row.kind} key={row.key}>
                    <button onClick={() => inspect(row.nodeId)} title={row.detail}>
                        <time dateTime={row.at}>{clock.format(new Date(row.at))}</time>
                        <span>{row.label}</span>
                        <strong>{row.from}{row.to && ' → ' + row.to}</strong>
                    </button>
                </li>)}</ol> : <p>暂无协作动态</p>}
        </aside>
    </>
}

function Inspector({ cell, cells, follow }: { cell: Cell; cells: Cell[]; follow?: () => void }) {
    const parent = cells.find(node => node.id === cell.parent)
    const inputs = cell.after.map(id => cells.find(node => node.id === id)?.name).filter(Boolean)
    return <section className="hive-inspector" data-state={cell.phase} aria-label="成员详情">
        <h2><Network size={16}/>成员详情{follow && <button onClick={follow}>跟随动态</button>}</h2>
        <div>
            <strong>{cell.name}</strong><span>{cell.label}</span>
        </div>
        <p>{cell.order} · {cell.engine}{parent && ' · 上级 ' + parent.name}</p>
        {cell.goal && <p>{cell.goal}</p>}
        {inputs.length > 0 && <p>前置交付 · {inputs.join('、')}</p>}
        {cell.feedback ? <p className="hive-note">退回意见 · {cell.feedback}</p> :
            cell.reworked && <p className="hive-note">{inputs.length ? '随前置重做' : '重新派工'}</p>}
    </section>
}
