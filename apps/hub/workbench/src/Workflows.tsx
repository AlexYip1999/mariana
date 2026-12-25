import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, GitFork, X } from 'lucide-react'
import type { Project, Task, Workflow, WorkflowChoice } from './model'
import './Workflows.css'

type Change = (fields: Record<string, unknown>) => void
type Row = Workflow['steps'][number] & { workflowId: string }
const version = (flow: Workflow) => flow.name + ' v' + flow.version
const rowsOf = (flow: Workflow): Row[] => flow.steps.map(step => ({ ...step, workflowId: flow.id }))

function Panel({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
    const ref = useRef<HTMLDialogElement>(null)
    useLayoutEffect(() => {
        const dialog = ref.current!
        dialog.showModal()
        return () => dialog.close()
    }, [])
    return createPortal(<dialog ref={ref} className="workflow-panel" aria-label={title} onCancel={close}>
        <header><BookOpen size={18}/><strong>{title}</strong>
            <button type="button" aria-label="关闭工作流" onClick={close}><X size={18}/></button>
        </header>
        {children}
    </dialog>, document.body)
}

export function SaveWorkflow({ task, project, busy, onSave }: {
    task: Task; project: Project; busy: boolean; onSave: Change
}) {
    const [open, setOpen] = useState(false)
    const [name, setName] = useState('')
    const [tags, setTags] = useState('')
    const [modules, setModules] = useState(() => task.steps.map(step => ({
        id: step.id!, module: step.module ?? step.name, lesson: step.lesson ?? '',
        goal: step.module ? step.goal! : '按本次任务目标完成' + step.name + '负责的部分',
        acceptance: step.acceptance ?? '',
    })))
    const flows = project.workflows?.filter(flow => flow.groupId === task.groupId) ?? []
    const saved = flows.find(flow => flow.sourceTaskId === task.id)
    if (saved) return <p className="auto-comment">已存为工作流 · {version(saved)}</p>
    if (!task.canLearn) return null
    const previous = flows.find(flow => flow.active && flow.name === name.trim())
    const known = flows.filter(flow => flow.active && !flow.stale).flatMap(flow => flow.steps)
    const valid = name.trim() && modules.every(row => row.module.trim() && row.goal.trim() && row.acceptance.trim())
    return <div className="workflow-entry">
        <button type="button" disabled={busy} onClick={() => setOpen(true)}><BookOpen size={15}/>存为工作流</button>
        {open && <Panel title="从已验收任务保存工作流" close={() => setOpen(false)}>
            <p>只在当前项目和工作组使用。请去掉一次性参数和私密内容，不会复制交付正文、私聊或审批。</p>
            <label>工作流名称<input value={name} onChange={event => setName(event.target.value)} placeholder="例如：奖励功能联调"/></label>
            <label>匹配词<input value={tags} onChange={event => setTags(event.target.value)} placeholder="签到、奖励、领奖（最多 8 项）"/></label>
            {modules.map((row, index) => <fieldset key={row.id}>
                <legend>{row.id} · {task.steps[index].name}</legend>
                {known.some(step => step.memberId === task.steps[index].memberId && step.lesson) &&
                    <label>沿用本岗模块与经验<select aria-label={row.id + ' 沿用本岗经验'} value="" onChange={event => {
                        const source = known[Number(event.target.value)]
                        setModules(modules.map(item => item === row ? { ...row, module: source.module,
                            lesson: [...new Set([source.lesson, row.lesson].filter(Boolean))].join('\n') } : item))
                    }}>
                        <option value="" disabled>选择已验收的本岗经验，可继续补充</option>
                        {known.map((step, position) => step.memberId === task.steps[index].memberId && step.lesson &&
                            <option key={position} value={position}>{step.module} · {step.lesson.slice(0, 48)}</option>)}
                    </select></label>}
                {(['module', 'goal', 'acceptance', 'lesson'] as const).map(key => {
                    const title = { module: '模块名称', goal: '通用分工', acceptance: '验收要求', lesson: '岗位经验（可选）' }[key]
                    const fields = { value: row[key], 'aria-label': row.id + ' ' + title,
                        onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                            setModules(modules.map(item => item === row ? { ...item, [key]: event.target.value } : item)) }
                    return <label key={key}>{title}{key === 'module' ? <input {...fields}/> : <textarea rows={2} {...fields}/>}</label>
                })}
            </fieldset>)}
            {previous && <p role="alert">将停用 {version(previous)}，未开工的旧方案需要重新核对。可在工作流库恢复。</p>}
            <footer><button type="button" className="btn" onClick={() => setOpen(false)}>取消</button>
                <button type="button" className="btn primary" disabled={!valid || busy} onClick={() => {
                    onSave({ name: name.trim(), tags: tags.split(/[,，、\s]+/).filter(Boolean), modules, currentId: previous?.id ?? null })
                    setOpen(false)
                }}>{previous ? '保存并启用新版本' : '保存工作流'}</button>
            </footer>
        </Panel>}
    </div>
}

function stats(project: Project, flow: Workflow) {
    const uses = project.tasks.filter(task => task.workflow?.sources.some(source => source.id === flow.id))
    const roots = new Set(uses.map(task => task.rootTaskId))
    const passed = new Set(uses.filter(task => task.stage === 'done').map(task => task.rootTaskId))
    const failed = new Set(uses.filter(task => !task.nextId && ['failed','rejected'].includes(task.stage))
        .map(task => task.rootTaskId))
    return { total: roots.size, passed: passed.size, failed: failed.size, rework: uses.filter(task => task.reworkScope).length }
}

function rank(text: string, flow: Workflow) {
    if (!flow.active || flow.stale) return -1
    const goal = text.normalize('NFKC').toLowerCase()
    const words = new Set([flow.name, ...flow.tags, ...flow.steps.map(step => step.module)])
    return [...words].filter(word => goal.includes(word.normalize('NFKC').toLowerCase())).length
}

export function WorkflowPicker({ project, groupId, text, busy, onChoose, onState }: {
    project: Project; groupId: string; text: string; busy: boolean
    onChoose: (choice: WorkflowChoice) => void; onState: Change
}) {
    const [selected, setSelected] = useState('')
    const [mode, setMode] = useState<WorkflowChoice['mode']>('reuse')
    const [rows, setRows] = useState<Row[]>([])
    const [includeLessons, setIncludeLessons] = useState(false)
    const flows = project.workflows?.filter(flow => flow.groupId === groupId) ?? []
    if (!project.intelligent || !flows.length) return null
    const candidates = flows.map(flow => ({ flow, score: rank(text, flow), usage: stats(project, flow) }))
        .sort((left, right) => right.score - left.score || right.usage.passed - left.usage.passed)
    const best = candidates[0]
    const current = candidates.find(item => item.flow.id === selected)
    const choice = current?.flow
    const active = flows.find(flow => flow.active && flow.name === choice?.name)
    const modules = flows.filter(flow => flow.active && !flow.stale).flatMap(rowsOf)
    function select(flow: Workflow, next: WorkflowChoice['mode'] = 'reuse') {
        setSelected(flow.id)
        setMode(next)
        setRows(rowsOf(flow))
        setIncludeLessons(false)
    }
    function submit() {
        if (!choice) return
        const args = mode === 'compose' ? { nodes: rows.map(row =>
            ({ workflowId: row.workflowId, stepId: row.id, goal: row.goal.trim(), after: row.after })) }
            : mode === 'derive' ? { id: choice.id, goals: rows.map(row => row.goal.trim()) } : { id: choice.id }
        onChoose({ mode, includeLessons, ...args })
        setSelected('')
    }
    return <div className="workflow-entry">
        <button type="button" disabled={busy} onClick={() => select(best.flow)}>
            <GitFork size={15}/>{best.score > 0 ? '匹配工作流 · ' + version(best.flow) : '项目工作流 · ' + flows.length}
        </button>
        {choice && current && <Panel title="项目工作流" close={() => setSelected('')}>
            <label>工作流版本<select value={selected} onChange={event => select(flows.find(flow => flow.id === event.target.value)!)}>
                {candidates.map(({flow, score}) => <option value={flow.id} key={flow.id}>
                    {version(flow)}{flow.stale ? ' · 岗位已变' : !flow.active ? ' · 停用' : score > 0 ? ' · 匹配' : ''}
                </option>)}
            </select></label>
            <p>未归档任务 · 使用 {current.usage.total} · 已验收 {current.usage.passed} · 失败或退回 {current.usage.failed} · 局部返工 {current.usage.rework}</p>
            <p>{choice.tags.length > 0 && '匹配词：' + choice.tags.join('、') + '。'}本次目标：{text || '请先填写团队目标'}</p>
            {choice.stale ? <p role="alert">岗位或配置已变化，请重新拟单并验收。</p> : choice.active &&
                <label>使用方式<select value={mode} onChange={event => select(choice, event.target.value as WorkflowChoice['mode'])}>
                    <option value="reuse">复用 · 保留分工和依赖</option>
                    <option value="derive">派生 · 调整本次分工</option>
                    <option value="compose">重编排 · 组合已验证模块</option>
                </select></label>}
            {rows.map((row, index) => <fieldset key={index}>
                <legend>D{index + 1} · {row.module} / {row.name}</legend>
                {mode !== 'reuse' ? <label>本次分工<textarea rows={2} value={row.goal} onChange={event =>
                    setRows(rows.map(item => item === row ? { ...item, goal: event.target.value } : item))}/></label> : <p>{row.goal}</p>}
                <p>验收：{row.acceptance}</p>
                {row.lesson && <p>岗位经验：{row.lesson}</p>}
                {mode === 'compose' && index > 0 ? <div>接收前置岗位的公开交付（不选则并行）
                    {rows.slice(0, index).map((source, prior) => {
                        const id = 'D' + (prior + 1)
                        return <label className="wf-check" key={id}><input type="checkbox" checked={row.after.includes(id)}
                            onChange={event => setRows(rows.map(item => item === row ? { ...item, after: event.target.checked
                                ? [...item.after, id].sort() : item.after.filter(value => value !== id) } : item))}/>
                            {id} · {source.module}</label>
                    })}
                </div> : <p>{row.after.length ? '接收公开交付：' + row.after.join('、') : '可独立执行'}</p>}
            </fieldset>)}
            {mode === 'compose' && <div className="wf-tools">
                <select aria-label="添加模块" value="" disabled={rows.length >= 8} onChange={event =>
                    setRows([...rows, { ...modules[Number(event.target.value)], after: [] }])}>
                    <option value="" disabled>＋ 添加已验证模块</option>
                    {modules.map((item, index) => <option key={index} value={index}>
                        {flows.find(flow => flow.id === item.workflowId)?.name} / {item.module} · {item.name}
                    </option>)}
                </select>
                <button type="button" className="btn" disabled={!rows.length} onClick={() => setRows(rows.slice(0, -1))}>移除末项</button>
                <button type="button" className="btn" onClick={() => setRows([])}>清空编排</button>
            </div>}
            {rows.some(row => row.lesson) && <label className="wf-check"><input type="checkbox" checked={includeLessons}
                onChange={event => setIncludeLessons(event.target.checked)}/>批准后仅向各自岗位附带上列经验</label>}
            <p>不调用主管，不复用旧成果。生成方案后仍需审批，当前项目的智能派工规则继续生效。</p>
            <footer>
                <button type="button" className="btn" disabled={busy || (!choice.active && choice.stale)} onClick={() => {
                    if (!window.confirm((choice.active ? '停用' : '启用') + version(choice) + '？原版本的待批方案将失效。')) return
                    onState({ workflowId: choice.id, currentId: active?.id ?? null, active: !choice.active })
                    setSelected('')
                }}>{choice.active ? '停用此版本' : '恢复此版本'}</button>
                <button type="button" className="btn primary" disabled={busy || !choice.active || choice.stale || !text ||
                    !rows.length || rows.some(row => !row.goal.trim())} onClick={submit}>生成待批方案</button>
            </footer>
        </Panel>}
    </div>
}
