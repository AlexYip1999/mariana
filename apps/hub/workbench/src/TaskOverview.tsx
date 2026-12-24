import { useState } from 'react'
import { ChevronRight, Layers3, PanelRightClose } from 'lucide-react'
import { statusOf } from './AutoPlan'
import { stages, taskPriority, type TeamEntry } from './model'
import { stepState, useTaskProgress } from './useProgress'
import './TaskOverview.css'

type Props = {
    entries: TeamEntry[]
    focus?: string
    busy: boolean
    close: () => void
    locate: (id: string) => void
}

function Crew({ project, task: source }: TeamEntry) {
    const task = useTaskProgress(source)
    const [selected, setSelected] = useState<number>()
    const step = selected !== undefined && task.steps[selected]
    const previous = project.tasks.find(t => t.id === task.parentId)
    const completed = task.steps.filter(item => item.status === 'succeeded').length
    return <section className="overview-crew">
        <h2><Layers3 size={17}/><span>{project.name}</span></h2>
        {task.steps.length > 0 ? <>
            <ol>{task.steps.map((item, index) =>
                <li key={item.id ?? index} data-state={stepState(item)}>
                    <button type="button" aria-expanded={selected === index} title={item.name + ' · ' + (item.goal || task.text)}
                        aria-label={'查看分工 ' + (item.id || index + 1) + ' ' + item.name}
                        onClick={() => setSelected(selected === index ? undefined : index)}>
                        <b aria-hidden><span>{Array.from(item.name)[0]}</span></b>
                        <strong>{item.name}</strong>
                        <span className="overview-order">{item.id ?? '工单 ' + (index + 1)}
                            {previous && item.id && !previous.steps.some(s => s.id === item.id) && ' · 新增'}</span>
                        {item.goal && <span className="overview-goal">{item.goal}</span>}
                        <small>{statusOf(task, item)}</small>
                    </button>
                </li>)}
            </ol>
            {step && <section className="overview-assignment" aria-label="岗位分工">
                <strong>{step.name}</strong>
                <p>{step.goal || task.text}</p>
                {!!step.after?.length && <p>前置交付 · {step.after.join('、')}</p>}
                {task.mode !== 'auto' && !!selected && <p>上一步 · {task.steps[selected - 1].name}</p>}
                {step.acceptance && <p>验收条件 · {step.acceptance}</p>}
            </section>}
            <div>已交付步骤<strong>{completed} / {task.steps.length}</strong></div>
            <progress aria-label="已交付步骤" max={task.steps.length} value={completed}/>
        </> : <p>{stages[task.stage]}</p>}
    </section>
}

export function TaskOverview({ entries, focus, busy, close, locate }: Props) {
    // Include earlier revisions so the selected deep link always has a matching overview.
    const ordered = [...entries].sort((a, b) =>
        taskPriority(a.task) - taskPriority(b.task) || b.task.createdAt.localeCompare(a.task.createdAt))
    const current = ordered.find(item => item.task.id === focus) ?? ordered[0]
    return <aside className="task-overview" aria-label="协作概览">
        <header>协作概览
            <button type="button" title="收起协作概览" aria-label="收起协作概览" onClick={close}><PanelRightClose size={17}/></button>
        </header>
        <div className="overview-scroll">
            <Crew key={current.task.id} {...current}/>
            <h3>会话任务 <small>{ordered.length}</small></h3>
            {ordered.map(entry => {
                const { task: item, project: owner } = entry
                return <button type="button" key={item.id} aria-label={'定位任务 ' + owner.name + ' · ' + stages[item.stage] + ' · ' + (item.feedback || item.text)}
                    className="overview-task" aria-current={entry === current || undefined}
                    onClick={() => locate(item.id)} disabled={busy} title={item.text}>
                    <span data-stage={item.stage}>{stages[item.stage]}</span>
                    <small>{item.nextId ? '已有新版' : owner.name}</small>
                    <ChevronRight size={14}/>
                    <p>{item.feedback || item.text}</p>
                </button>
            })}
        </div>
    </aside>
}
