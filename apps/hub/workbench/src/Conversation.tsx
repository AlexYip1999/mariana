/* Adapted from Rowboat project-task-conversation.tsx and dispatch-graph.tsx (Apache-2.0).
 * Mariana supports both manual handoffs and assistant proposals (2026-12-17). */
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
    Activity, ArrowDown, ArrowRight, ArrowUp, ArrowUpRight, Check, ChevronDown, ClipboardCheck,
    FileText, GitFork, ListTodo, Maximize, Minus, PanelRightClose, PanelRightOpen,
    Plus, Sparkles, UserRoundCheck, UsersRound, X,
} from 'lucide-react'
import { engines, stages, type Group, type Member, type Project, type Task } from './model'
import { AutoPlan, type AutoActions } from './AutoPlan'
import { WorkflowPicker } from './Workflows'
import type { WorkflowChoice } from './model'
import { AutoBoard, AutoDetail } from './AutoBoard'
import { engineLabel, hasAutonomy, Subteam } from './Subteam'
import { NativeReceipts } from './NativeDelegation'
import { stepState, useTaskProgress } from './useProgress'
import { setPreferences, usePreference } from './preferences'
import { useWindowDraft } from './drafts'
import { Delivery, MessageBody } from './MessageBody'
import './Auto.css'

interface Props extends AutoActions {
    project: Project
    groupId: string
    task?: Task
    busy: boolean
    onPropose: (text: string, memberIds: string[], goals: string[]) => void
    onAuto: (text: string, workflow?: WorkflowChoice) => void
    onWorkflowState: (fields: Record<string, unknown>) => void
    onAdd?: () => void
}

const stepStatus = { pending: '等待执行', running: '执行中', waiting_review: '待人工审阅', reported: '已反馈', succeeded: '已完成', failed: '执行失败', rejected: '拒绝交付', cancelled: '已取消' }
const tone = { pending: 'proposed', running: 'working', waiting_review: 'reviewing', reported: 'submitted', succeeded: 'accepted', failed: 'blocked', rejected: 'blocked', cancelled: 'cancelled' }

export function roster(project: Project, group: Group) {
    // One person can occupy seats in several groups. Use their first position within this branch.
    const seats = new Map<string, { member: Member, group: Group }>()
    const members = new Map(project.members.map(member => [member.id, member]))
    function visit(node: Group) {
        for (const id of [node.leadId, ...node.memberIds]) {
            const member = id && members.get(id)
            if (member && !seats.has(member.id)) seats.set(member.id, { member, group: node })
        }
        for (const child of project.groups) if (child.parentId === node.id) visit(child)
    }
    visit(group)
    return seats
}

function Draft({ project, group, busy, onPropose, onAuto, onAdd, onWorkflowState }: Props & { group: Group }) {
    const seats = roster(project, group)
    const [text, setText] = useState('')
    const [automatic, setAutomatic] = useState(false)
    const lead = group.leadId ? seats.get(group.leadId)?.member : undefined
    const planner = lead?.name ?? '本地助理'
    const submitLabel = automatic ? '生成开工方案' : '提交开工方案'
    const [goals, setGoals] = useState<Record<string, string>>({})
    // Use the current roster until the first explicit selection, including seats added in the draft.
    const [chosen, setChosen] = useState<string[]>()
    useWindowDraft(!!text.trim() || Object.values(goals).some(s => !!s.trim()))
    const order = chosen?.filter(id => seats.has(id)) ?? [...seats.keys()].slice(0, 8)
    const rows = [...order, ...[...seats.keys()].filter(id => !order.includes(id))]
    const tooLong = new TextEncoder().encode(text.trim()).length > 8192
    const ready = !busy && (automatic ? seats.size > 0 : order.length > 0) && !tooLong && !!text.trim()
    function move(index: number, offset: number) {
        const result = [...order]
        const [id] = result.splice(index, 1)
        result.splice(index + offset, 0, id)
        setChosen(result)
    }
    return <div className="project-task-workspace"><div className="project-task-start">
        <div className="project-task-start-inner">
            <ListTodo size={27} strokeWidth={1.45} aria-hidden />
            <h2>{automatic ? '想让团队完成什么？' : '安排团队任务'}</h2>
            <div className="assignment-mode" role="group" aria-label="派工方式">
                <button type="button" aria-pressed={!automatic} disabled={busy} onClick={() => setAutomatic(false)}>
                    <UsersRound size={14}/>手动派工
                </button>
                <button type="button" aria-pressed={automatic} disabled={busy} onClick={() => setAutomatic(true)}>
                    <Sparkles size={14}/>助理拆单
                </button>
            </div>
            <form className="project-task-prompt" onSubmit={event => {
                event.preventDefault()
                if (!ready) return
                if (automatic) onAuto(text.trim())
                else onPropose(text.trim(), order, order.map(id => goals[id]?.trim() ?? ''))
            }}>
                <textarea aria-label="任务内容" placeholder={automatic ? '描述目标和验收要求，例如先开发战斗回放，再测试结果是否一致…' : '填写任务目标，在下方安排各岗位的交接顺序与分工'} rows={2}
                    value={text} readOnly={busy} onChange={event => setText(event.target.value)}
                    onKeyDown={event => {
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                            event.preventDefault()
                            event.currentTarget.form?.requestSubmit()
                        }
                    }} />
                {tooLong && <p role="alert">任务内容不能超过 8192 个 UTF-8 字节。</p>}
                <div className="project-task-prompt-actions">
                    <span aria-live="polite">{automatic ? '批准方案后才会派工' : seats.size && !order.length ? '请先选择执行岗位' : '提交后等待你批准开工'}</span>
                    <button type="submit" className="btn primary" aria-label={submitLabel} title={submitLabel} disabled={!ready}>
                        {submitLabel}<ArrowUp size={16} />
                    </button>
                </div>
            </form>
            {automatic && <WorkflowPicker project={project} groupId={group.id} text={text.trim()} busy={busy}
                onChoose={workflow => onAuto(text.trim(), workflow)} onState={onWorkflowState} />}
            {seats.size > 0 && automatic && <div className="assignment-scope">
                <p>{lead && lead.engine !== 'offline'
                    ? planner + ' 将通过 ' + engineLabel(lead) + ' 拟单。发送目标和岗位信息前会单独确认。'
                    : planner + ' 将在本机按目标、组织关系和岗位能力匹配人选，不调用外部模型。'}</p>
                <details>
                    <summary>查看本组及下属组的 {seats.size} 个候选岗位</summary>
                    <ul>{[...seats.values()].map(({ member, group: owner }) => <li key={member.id}>
                        <strong>{member.name}</strong> · {owner.name}
                        <small>{member.skills?.join('、') || '未设置能力标签'}</small>
                    </li>)}</ul>
                </details>
            </div>}
            {seats.size > 0 && !automatic && <details className="task-seat-picker">
                <summary><UsersRound size={15} />交接顺序与分工 · 已选 {order.length} / 8 <ChevronDown size={14} /></summary>
                <ol>{rows.map((id, index) => {
                    const { member, group: owner } = seats.get(id)!
                    const checked = index < order.length
                    return <li key={id}>
                        <label><input type="checkbox" checked={checked} disabled={busy || !checked && order.length >= 8}
                            onChange={() => setChosen(checked ? order.filter(item => item !== id) : [...order, id])} />
                            {checked && <b>{index + 1}</b>}<span>{member.name}<small>{owner.name} · {engineLabel(member)}
                                {hasAutonomy(member) ? ' · 自主派工' : member.delegation && ' · 子团队 ' + member.delegation.members.length + ' 人'}
                                {member.nativeTeam && ' · 原生子 Agent × 2'}</small></span>
                        </label>
                        {checked && <>
                            <button type="button" aria-label={'上移' + member.name} disabled={busy || !index} onClick={() => move(index, -1)}><ArrowUp size={14} /></button>
                            <button type="button" aria-label={'下移' + member.name} disabled={busy || index === order.length - 1} onClick={() => move(index, 1)}><ArrowDown size={14} /></button>
                            <input type="text" className="step-goal" aria-label={member.name + '本次分工'} placeholder="本次分工（可选）"
                                value={goals[id] ?? ''} maxLength={2048} disabled={busy}
                                onChange={event => setGoals({ ...goals, [id]: event.target.value })} />
                        </>}
                    </li>
                })}</ol>
            </details>}
            {!seats.size && <p>当前组织下没有可执行的岗位，请先添加成员。</p>}
            {onAdd && <button type="button" className="task-add" disabled={busy} onClick={onAdd}>
                添加{group.parentId ? '组' : '项目'}岗位 <ArrowUpRight size={13} />
            </button>}
        </div>
    </div></div>
}

function Result({ task }: { task: Task }) {
    if (!task.result && !task.error) return null
    const simulated = task.result?.startsWith('simulated:') && task.steps.at(-1)?.engine === 'offline'
    return <section className="project-task-card">
        <header><ClipboardCheck size={16} /><h2>{task.stage !== 'done' ? stages[task.stage] : simulated ? '离线模拟结果' : '最终交付'}</h2></header>
        {task.error && <p role="alert">{task.error}</p>}
        {task.result && <Delivery text={task.result} simulated={simulated}/>}
    </section>
}

function Plan(props: Props & { task: Task }) {
    const { task } = props
    return <div className="project-task-chat">
        <div className="org-task-history"><div className="org-task-messages">
            <article className="org-task-message" data-own>
                <header><strong>你</strong><time dateTime={task.createdAt}>{new Date(task.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time></header>
                <MessageBody text={task.text}/>
            </article>
            <TaskPlan {...props} />
        </div></div>
    </div>
}

export function TaskPlan(props: AutoActions & { project: Project; task: Task; inline?: boolean }) {
    const { busy, onApprove, onCancel } = props
    const task = useTaskProgress(props.task)
    const pending = task.stage === 'pending'
    const external = task.steps.filter(step => step.status === 'pending' && !step.reused && step.engine !== 'offline')
    const summary = window.marianaDesktop && pending && <div className="desktop-approval" aria-label="派工核对">
        <ClipboardCheck size={16}/>
        <div><strong>{task.steps.length} 张工单 · {external.length ? external.length + ' 张使用外部引擎' :
                task.steps.some(s => s.reused || s.status === 'succeeded') ? '本次无外部调用' : '全部离线模拟'}</strong>
            <span>{task.mode === 'auto' ? task.steps.filter(s => s.status === 'pending' && !s.reused &&
                !s.after?.some(id => !task.steps.some(p => p.id === id && p.status === 'succeeded'))).length + ' 张可先开始' : '按工单顺序交接'}
                {external.length ? ' · 执行前请核对接收人和资料范围' : ' · 不调用外部模型'}</span>
        </div>
    </div>
    if (task.mode === 'auto') return <>{summary}<AutoPlan key={task.stage} {...props} task={task} /></>
    return <>
        {summary}
        <section className="project-task-card" aria-label="开工方案">
            <header><FileText size={16} /><h2>开工方案</h2><small>{task.steps.length} 个岗位 · 顺序交接</small></header>
            <ol>{task.steps.map((step, index) => <li key={step.memberId}><details>
                <summary><ChevronDown size={13} /><strong>{index + 1}. {step.goal || step.name}</strong>
                    <small>{step.goal ? step.name : engines[step.engine]}{step.nativeTeam && ' · 子 Agent × 2'}
                        {!pending && <span data-state={stepState(step)}> · {stepStatus[stepState(step)]}</span>}</small></summary>
                {step.goal && <p>{engines[step.engine]} · {step.goal}</p>}
                <p>{index ? '前置交付 · ' + task.steps[index - 1].name : '开工审批后接收任务'}</p>
                <p>{index < task.steps.length - 1 ? '交接给 · ' + task.steps[index + 1].name : '负责最终交付'}</p>
            </details><Subteam record={step} /><NativeReceipts ids={step.children}/></li>)}</ol>
            {pending && task.steps.every(step => step.engine === 'offline') && <small>离线模拟仅验证交接，不调用模型。</small>}
            {(pending || task.stage === 'running') && <footer>
                {pending && <button type="button" className="btn primary" disabled={busy} onClick={onApprove}><Check size={14} />批准并开工</button>}
                <button type="button" className="btn" disabled={busy} onClick={onCancel}>撤回任务</button>
            </footer>}
        </section>
        <Result task={task} />
    </>
}

export function Flow({ task: original, group, project }: { task: Task, group: Group, project: Project }) {
    const task = useTaskProgress(original)
    const [selected, setSelected] = useState<number>()
    const [manualScale, setManualScale] = useState<number>()
    const [fit, setFit] = useState(1)
    const viewport = useRef<HTMLDivElement>(null)
    const board = useRef<HTMLDivElement>(null)
    const zoom = manualScale ?? fit
    useLayoutEffect(() => {
        const measure = () => {
            if (!viewport.current?.clientWidth || !board.current?.offsetWidth) return
            const ratio = viewport.current.clientWidth / board.current.offsetWidth
            // Auto diagrams include both approval and acceptance. Keep the gates
            // in view for short desktop flows, with panning for larger graphs.
            const minimum = task.mode === 'auto' && viewport.current.clientWidth >= 560 ? .45 : .58
            setFit(Math.min(1, Math.max(minimum, ratio)))
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(viewport.current!)
        return () => observer.disconnect()
    }, [task.mode, task.steps.length])
    const pending = task.stage === 'pending'
    const withdrawn = task.stage === 'withdrawn'
    const gateStatus = pending ? '待人工处理' : withdrawn ? '已撤回' : '已批准'
    const info = selected === undefined ? undefined : task.steps[selected]
    const status = (step: Task['steps'][number]) => pending ? '拟议' : stepStatus[stepState(step)]
    const toggle = (index: number) => setSelected(selected === index ? undefined : index)
    return <section className="project-task-flow" aria-label="任务流程">
        <h2><GitFork size={15} aria-hidden />任务流程</h2>
        <div className="organization-dispatch-canvas">
            <div className="odc-toolbar">
                <div className="odc-legend">
                    <span className="odc-key odc-group-scope"><UsersRound /><span>派工组 · {group.name}</span></span>
                    <span className="odc-key"><ArrowRight size={15} />{pending ? '拟派工' : task.mode === 'auto' ? '交付依赖' : '顺序交接'}</span>
                    <span className="odc-key odc-human-key"><UserRoundCheck />人工环节</span>
                </div>
                <div className="odc-zoom" role="group" aria-label="画布缩放">
                    <button aria-label="缩小" disabled={zoom <= .25} onClick={() => setManualScale(Math.max(.25, zoom - .1))}><Minus /></button>
                    <span>{Math.round(zoom * 100)}%</span>
                    <button aria-label="放大" disabled={zoom >= 1.6} onClick={() => setManualScale(Math.min(1.6, zoom + .1))}><Plus /></button>
                    <button aria-label="适应画布" title="适应画布" onClick={() => {
                        if (viewport.current && board.current) setManualScale(Math.min(1, viewport.current.clientWidth / board.current.offsetWidth))
                    }}><Maximize /></button>
                </div>
            </div>
            <div ref={viewport} className="odc-viewport" tabIndex={0} aria-label="工单流程图" role="region"
                onPointerDown={event => {
                    if (event.pointerType !== 'mouse' || event.button !== 0 || (event.target as Element).closest('button')) return
                    event.currentTarget.setPointerCapture(event.pointerId)
                    event.currentTarget.dataset.panning = 'true'
                }}
                onLostPointerCapture={event => { delete event.currentTarget.dataset.panning }}
                onPointerMove={event => {
                    if (event.currentTarget.dataset.panning) event.currentTarget.scrollBy(-event.movementX, -event.movementY)
                }}>
                <div className="odc-center">{task.mode === 'auto'
                    ? <AutoBoard task={task} board={board} zoom={zoom} selected={selected} toggle={toggle} />
                    : <div ref={board} className="task-route" style={{ zoom }}>
                    <div className="odc-unit">
                        <button className="odc-node odc-order" data-kind="human" data-state={pending ? 'waiting' : withdrawn ? 'cancelled' : 'accepted'}
                            data-gate-status={pending ? 'pending' : withdrawn ? 'cancelled' : 'approved'}
                            aria-pressed={selected === -1} onClick={() => toggle(-1)}>
                            <span className="odc-node-header"><ClipboardCheck />开工审批</span>
                            <strong className="odc-goal">{task.text}</strong>
                            <span className="odc-node-status"><i />{gateStatus}</span><i className="odc-port" data-port="out" />
                        </button>
                    </div>
                    {task.steps.map((step, index) => <div className="odc-unit" data-folder key={step.memberId}>
                        <button className="odc-node odc-order" data-state={tone[stepState(step)]} data-running={stepState(step) === 'running' || undefined}
                            aria-pressed={selected === index} onClick={() => toggle(index)}>
                            <span className="odc-node-header"><FileText /><span>{step.name}</span><small>{index + 1}</small></span>
                            <strong className="odc-goal">{step.goal || task.text}</strong>
                            <span className="odc-node-status">{stepState(step) === 'running' ? <Activity /> : <i />}{status(step)}</span>
                            <i className="odc-port" data-port="in" />
                            {index < task.steps.length - 1 && <i className="odc-port" data-port="out" />}
                        </button>
                        <button className="odc-output" aria-pressed={selected === index} onClick={() => toggle(index)}>
                            <span>交付</span><span className="odc-delivery-code">D{index + 1}</span>
                            <span className="odc-output-title">{task.steps[index + 1]?.name ?? '最终结果'}</span>
                            <span className="odc-output-status">{step.status === 'succeeded' ? '已交付' : status(step)}</span>
                        </button>
                    </div>)}
                </div>}</div>
            </div>
            {selected !== undefined && <section className="odc-delivery-detail" aria-label="节点详情">
                <button className="odc-close-delivery" aria-label="关闭节点详情" onClick={() => setSelected(undefined)}><X /></button>
                {task.mode === 'auto' ? <AutoDetail task={task} project={project} index={selected} /> : <>
                {info ? <>
                    <strong>{info.name} · {status(info)}</strong>
                    {info.goal && <p>{info.goal}</p>}
                    <p>{engines[info.engine]}{info.nativeTeam && ' · 原生子 Agent × 2'} ·
                        {selected ? ' 接收自 ' + task.steps[selected - 1].name : ' 接收发起人任务'}</p>
                    <Subteam record={info} />
                    <NativeReceipts ids={info.children}/>
                    <p>{task.steps[selected + 1] ? '下一岗位 · ' + task.steps[selected + 1].name : '负责最终交付'}</p>
                </> : <strong>开工审批 · {gateStatus}</strong>}
                <p>{task.text}</p>
                </>}
            </section>}
        </div>
    </section>
}

export function Conversation(props: Props) {
    const { project, groupId, task } = props
    const wide = usePreference('wide')
    const split = usePreference('split')
    const workspace = useRef<HTMLDivElement>(null)
    const group = project.groups.find(item => item.id === (task?.groupId ?? groupId))
    if (!group) return <p role="alert">找不到发起任务的组织。</p>
    const lead = task ? task.leadName : project.members.find(member => member.id === group.leadId)?.name
    const setWidth = (value: number) => setPreferences({ split: Math.min(70, Math.max(30, Math.round(value))) })
    return <section className="project-task-pane org-theme" aria-label="项目任务">
        <header className="project-task-heading">
            <div>
                <h1 title={task?.text}>{task?.text ?? '新任务'}</h1>
                <dl className="project-task-origin" aria-label="任务归属">
                    <div><dt>{group.parentId ? '发起组' : '发起项目'}</dt><dd>{group.name}</dd></div>
                    <div><dt>{group.parentId ? '组长' : '项目助理'}</dt><dd>{lead ?? '未设置'}</dd></div>
                </dl>
            </div>
            {task && <>
                <button type="button" className="project-task-wide-toggle" aria-pressed={wide} onClick={() => setPreferences({ wide: !wide })}>
                    {wide ? <PanelRightOpen size={14} /> : <PanelRightClose size={14} />}{wide ? '显示流程' : '宽屏阅读'}
                </button>
                <span role="status" className="project-task-status">{stages[task.stage]}</span>
            </>}
        </header>
        {!task ? <Draft key={group.id} {...props} group={group} /> :
            <div ref={workspace} className="project-task-workspace" data-with-flow={!wide || undefined} data-wide={wide || undefined}
                style={{ '--chat-split': split + '%' } as CSSProperties}>
                <Plan key={task.id} {...props} task={task} />
                {!wide && <>
                    <div role="separator" aria-orientation="vertical" aria-label="调整任务与流程图宽度" title="拖动调整宽度，双击重置"
                        tabIndex={0} aria-valuemin={30} aria-valuemax={70} aria-valuenow={split} className="project-task-splitter"
                        onDoubleClick={() => setWidth(44)}
                        onKeyDown={event => {
                            if (event.key === 'ArrowLeft') setWidth(split - 2)
                            else if (event.key === 'ArrowRight') setWidth(split + 2)
                            else if (event.key === 'Enter') setWidth(44)
                            else return
                            event.preventDefault()
                        }}
                        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
                        onPointerMove={event => {
                            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
                            const { left, width } = workspace.current!.getBoundingClientRect()
                            setWidth(100 * (event.clientX - left) / width)
                        }} />
                    <Flow key={task.id} task={task} group={group} project={project} />
                </>}
            </div>}
    </section>
}

