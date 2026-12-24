import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
    Activity, ArrowUpRight, Bell, ChevronsRight, Maximize, MessageSquare, Minus,
    Network, PanelsTopLeft, Plus, UsersRound, X,
} from 'lucide-react'
import { inProgress, needsAttention, stages, type TeamEntry } from './model'
import { useTeamProgress } from './useProgress'
import { hiveNetwork, type HiveAgent, type HiveInteraction, type HiveNetwork } from './HiveNetwork'
import { networkLayout } from './NetworkLayout'
import './HiveOverview.css'

type PickTask = { choose: (id: string, node?: string) => void }
type Focus = { selected?: HiveAgent; select: (id?: string) => void }
const clock = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
const kinds = { assigned: '派工', reported: '反馈', returned: '退回' } as const
const busy = (agent: HiveAgent) => ['running', 'coordinating', 'rework'].includes(agent.phase)

function cardName(name: string) {
    const letters = Array.from(name)
    return letters.length <= 16 ? name : letters.slice(0, 6).join('') + '…' + letters.slice(-8).join('')
}

function cardProject(project: string) {
    const letters = Array.from(project)
    return letters.length <= 6 ? project : letters.slice(0, 2).join('') + '…' + letters.slice(-3).join('')
}

function keepInView(canvas: HTMLDivElement, center = false) {
    const selected = canvas.querySelector<HTMLElement>('.hive-agent[aria-pressed=true]')
    if (!selected) return
    const rect = selected.getBoundingClientRect(), box = canvas.getBoundingClientRect()
    const x = rect.left - box.left, y = rect.top - box.top
    if (center || x < 0 || y < 0 || x + rect.width > canvas.clientWidth || y + rect.height > canvas.clientHeight) {
        canvas.scrollBy(x + (rect.width - canvas.clientWidth) / 2, y + (rect.height - canvas.clientHeight) / 2)
    }
}

function NetworkMap({ network, selected, select }: { network: HiveNetwork } & Focus) {
    const { vertices, paths, width, height } = useMemo(() =>
        networkLayout(network.agents, network.links), [network])
    const canvas = useRef<HTMLDivElement>(null)
    const [fit, setFit] = useState(1)
    const [manual, setManual] = useState<number | 'fit'>()
    const zoom = manual === 'fit' ? fit : manual ?? Math.max(.9, fit)
    useLayoutEffect(() => {
        if (selected && canvas.current) keepInView(canvas.current, true)
    }, [selected?.id, zoom])
    function inspect(id?: string) {
        select(id)
        if (id && zoom < 1) setManual(1)
    }
    useLayoutEffect(() => {
        const el = canvas.current!
        const sync = () => {
            if (!el.clientWidth || !el.clientHeight) return
            setFit(Math.min(1.1, el.clientWidth / width, el.clientHeight / height))
            keepInView(el)
        }
        sync()
        const resize = new ResizeObserver(sync)
        resize.observe(el)
        return () => resize.disconnect()
    }, [width, height])
    const neighbors = new Set([selected?.id])
    for (const { fromId, toId } of network.links) {
        if (fromId === selected?.id) neighbors.add(toId)
        if (toId === selected?.id) neighbors.add(fromId)
    }
    return <div className="hive-stage">
        <div className="hive-toolbar">
            {Object.entries(kinds).map(([kind, label]) => <span key={kind} data-exchange={kind}>{label}</span>)}
            {vertices.length > 5 && <select aria-label="定位协作成员" value={selected?.id ?? ''}
                onChange={e => inspect(e.target.value || undefined)}>
                <option value="">定位成员</option>
                {vertices.map(({ agent }) => <option key={agent.id} value={agent.id}>
                    {agent.name} · {agent.roles[0].entry.project.name}
                </option>)}
            </select>}
            <div className="hive-zoom" role="group" aria-label="协作图缩放">
                <button aria-label="缩小协作图" title="缩小" disabled={zoom <= .35}
                    onClick={() => setManual(Math.max(.35, zoom - .15))}><Minus size={15}/></button>
                <button title="适应窗口" aria-label="适应窗口" onClick={() => setManual('fit')}>
                    <Maximize size={13}/>{Math.round(zoom * 100)}%
                </button>
                <button aria-label="放大协作图" title="放大" disabled={zoom >= 1.8}
                    onClick={() => setManual(Math.min(1.8, zoom + .15))}><Plus size={15}/></button>
            </div>
        </div>
        <div ref={canvas} className="hive-canvas" tabIndex={0} aria-label="协作画布" role="region"
            onPointerDown={event => {
                if (event.pointerType !== 'mouse' || event.button !== 0 || (event.target as Element).closest('button')) return
                event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId) && event.pointerType === 'mouse')
                    event.currentTarget.scrollBy(-event.movementX, -event.movementY)
            }}>
            <div className="hive-map" role="group" aria-label="Agent 协作网络" style={{ width, height, zoom }}>
                <svg className="hive-connections" width={width} height={height} aria-hidden>
                    <defs>{Object.keys(kinds).map(kind => <marker key={kind} id={'hive-' + kind} data-exchange={kind}
                        orient="auto" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse">
                        <path d="M0 0 8 4 0 8Z" fill="var(--exchange)"/>
                    </marker>)}</defs>
                    {paths.map(({ key, d, link, x, y }) => {
                        const { last } = link
                        const muted = selected && selected.id !== link.fromId && selected.id !== link.toId
                        const moving = inProgress(last.entry) && network.links[0]?.last.key === last.key
                        return <g key={key} data-exchange={last.kind} data-muted={muted || undefined}>
                            <title>{last.from} → {last.to} · {last.label} · 共 {link.count} 次互动</title>
                            <path d={d} markerEnd={'url(#hive-' + last.kind + ')'}/>
                            {moving && <path key={last.key} className="hive-flow" d={d}/>}
                            {(!muted && (selected || paths.length <= 8)) && <g transform={'translate(' + x + ' ' + y + ')'}>
                                <rect x="-21" y="-11" width="42" height="22" rx="7"/>
                                <text textAnchor="middle" dy=".35em">{last.kind === 'assigned' && last.attempt === 2
                                    ? '重派' : kinds[last.kind as keyof typeof kinds]}</text>
                            </g>}
                        </g>
                    })}
                </svg>
                {vertices.map(({ agent, x, y }) => {
                    const { id, name, phase, label, roles } = agent
                    const pressed = id === selected?.id
                    const short = cardName(name)
                    const project = roles[0].entry.project.name
                    const projects = new Set(roles.map(r => r.entry.project.id))
                    return <button className="hive-agent" key={id} data-long={Array.from(name).length > 6 || undefined} data-state={phase}
                        data-muted={selected && !neighbors.has(id) || undefined}
                        aria-pressed={pressed} aria-label={name + ' · ' + label}
                        title={name + ' · ' + roles[0].entry.project.name + ' · ' + label}
                        style={{ left: x, top: y }} onClick={() => inspect(pressed ? undefined : id)}>
                        <span aria-hidden>{Array.from(name)[0]}</span>
                        <strong>{short}</strong>
                        <small>{projects.size > 1 ? projects.size + ' 个项目' : roles[0].cell.engine}</small>
                        <em><i/>{label}{short !== name && <b title={project}>{projects.size > 1
                            ? projects.size + ' 个项目' : cardProject(project)}</b>}</em>
                    </button>
                })}
            </div>
        </div>
        <p className="hive-hint">{zoom < .72 && vertices.length > 5 ? '选择上方成员或点击卡片，放大查看完整名称和协作记录。' : paths.length ? '箭头表示最近一次互动的方向，点击 Agent 查看往来记录。' :
            '当前只有执行记录，尚无 Agent 之间的互动。'}</p>
    </div>
}

function Feed({ events, selected, choose, select }: { events: HiveInteraction[] } & PickTask & Focus) {
    const [pairOnly, setPairOnly] = useState(false)
    const [limit, setLimit] = useState(40)
    const rows = events.filter(row => (!pairOnly || row.toId) &&
        (!selected || row.fromId === selected.id || row.toId === selected.id))
    return <aside className="hive-info hive-stream" aria-label="全局协作动态">
        {selected && <section className="hive-profile" aria-label="参与任务">
            <h2><UsersRound size={16}/><span>{selected.name}</span>
                <button onClick={() => select()} aria-label="清除成员筛选"><X size={16}/></button></h2>
            {selected.roles.map(({ entry, cell }) =>
                <button key={entry.task.id + '/' + cell.id} onClick={() => choose(entry.task.id, cell.id)}
                    data-state={cell.phase} title={'打开任务流程 · ' + entry.task.text}>
                    <span>{entry.project.name} · {cell.order}</span><ArrowUpRight size={15}/>
                    <strong>{cell.goal || entry.task.text}</strong>
                    <small>{cell.name} · {cell.label}</small>
                </button>)}
        </section>}
        <h2><Activity size={16}/>{selected ? '成员动态' : '全局动态'}<small>{rows.length}</small>
            <button type="button" className="hive-only" aria-pressed={pairOnly}
                onClick={() => setPairOnly(!pairOnly)}>只看互动</button>
        </h2>
        {!rows.length && <p>{pairOnly ? '暂无互动记录。' : '暂无执行记录。'}</p>}
        <ol className="hive-events">{rows.slice(0, limit).map(row =>
            <li key={row.key} data-kind={row.kind}>
                <button onClick={() => choose(row.entry.task.id, row.nodeId)}
                    title={row.entry.task.text + ' · 查看任务流程'}>
                    <time dateTime={row.at} title={new Date(row.at).toLocaleString('zh-CN')}>{clock.format(new Date(row.at))}</time>
                    <span>{row.label}</span>
                    <strong>{row.from}{row.to && ' → ' + row.to}</strong>
                    {row.detail && <small>{row.detail}</small>}
                    <small>{row.entry.project.name} · {row.order}<ArrowUpRight size={12}/></small>
                </button>
            </li>)}
            {rows.length > limit && <li><button onClick={() => setLimit(limit + 40)}>更早的动态</button></li>}
        </ol>
    </aside>
}

export function HiveOverview({ entries, choose, error, agent, select }: {
    entries: TeamEntry[]; error: string; agent?: string
} & PickTask & Pick<Focus, 'select'>) {
    const tasks = useTeamProgress(entries)
    const network = useMemo(() => hiveNetwork(tasks), [tasks])
    const [queue, setQueue] = useState(false)
    const selected = network.agents.find(a => a.id === agent)
    const attention = tasks.filter(needsAttention)
    const projects = new Set(tasks.map(entry => entry.project.id))
    const waiting = !network.agents.length
    const showQueue = !!attention.length && (waiting || queue)
    return <>
        <main className="hive-main hive-overview">
            <header><h1><Network size={21}/>全局协作</h1>
                {window.marianaDesktop && <button className="btn hive-monitor" aria-label="在独立窗口监看"
                    title="在独立窗口监看" onClick={() => void window.marianaDesktop?.monitor()}>
                    <PanelsTopLeft size={16}/><span>独立窗口</span>
                </button>}
                <button className="btn" disabled={waiting || !attention.length} aria-pressed={showQueue}
                    onClick={() => setQueue(!queue)}>
                    {showQueue && !waiting ? <><Network size={15}/>返回网络</> : <><Bell size={15}/>待我处理 {attention.length}</>}
                </button>
            </header>
            {error && <p role="alert">{error}</p>}
            <div className="hive-summary">
                <span><UsersRound size={15}/>{network.agents.length} 个 Agent · {projects.size} 个项目</span>
                <span><Activity size={15}/>{network.agents.filter(busy).length} 个活跃</span>
                <span><MessageSquare size={14}/>{network.links.reduce((n, link) => n + link.count, 0)} 次互动</span>
            </div>
            {showQueue ? <section className="hive-queue" aria-label="协作待办">
                <h2>待我处理</h2>
                {waiting && <p>开工后，这里会显示参与协作的 Agent 和实际互动。</p>}
                {attention.map(({ task, project }) => <button key={task.id} onClick={() => choose(task.id)}>
                    <span data-stage={task.stage}>{stages[task.stage]}</span><small>{project.name}</small>
                    <strong>{task.feedback || task.text}</strong><ChevronsRight size={16}/>
                </button>)}
            </section> : waiting ? <div className="hive-empty"><Network size={36}/>
                <p>{tasks.some(inProgress) ? '正在等待执行记录…' : '尚无协作记录。可以从任务列表查看原始流程。'}</p>
            </div> : <NetworkMap network={network} selected={selected} select={select}/>}
        </main>
        <Feed selected={selected} select={select} choose={choose} events={network.events}/>
    </>
}
