import { useState } from 'react'
import { ChevronRight, ArrowLeft } from 'lucide-react'
import { Artifact } from './AutoPlan'
import { Modal } from './Dialogs'
import { hubRequest, stages, type Archive, type Task, type Member, type Group } from './model'
import { TaskActivity } from './ActivityFeed'

type RecordSet = Archive & { tasks: Task[]; groups: Group[]; members: Pick<Member, 'id' | 'name' | 'engine'>[] }
const date = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false })

export function ArchiveDialog({ entries, close }: { entries: Archive[]; close: () => void }) {
    const [record, setRecord] = useState<RecordSet>()
    const [selected, setSelected] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    async function read(id: string) {
        setBusy(true)
        setSelected('')
        setError('')
        try { setRecord(await hubRequest<RecordSet>('project.archived', { id })) }
        catch (err) { setError(err instanceof Error ? err.message : '归档暂时不可用。') }
        finally { setBusy(false) }
    }
    return <Modal title="项目与任务归档" busy={busy} close={close}>
        <div className="project-archive">
            {error && <p role="alert">{error}</p>}
            {busy && <p role="status">正在读取归档…</p>}
            {!record ? entries.map(entry => <button key={entry.id} className="project-window-inbox-item"
                type="button" disabled={busy} onClick={() => void read(entry.id)}>
                <span>{entry.name} · {entry.kind === 'project' ? '项目归档' : '任务归档'}
                    <small>{date(entry.at)} · {entry.count} 条记录</small></span>
                <ChevronRight size={16} />
            </button>) : <>
                <div><button type="button" className="btn" onClick={() => setRecord(undefined)}>
                    <ArrowLeft size={14} />全部归档</button></div>
                <h3>{record.name}</h3>
                <small>归档于 {date(record.at)} · 只读</small>
                {record.groups.map(g => <p key={g.id}>{g.name} · {g.memberIds.map(id =>
                    record.members.find(m => m.id === id)?.name).join('、') || '无在岗成员'}</p>)}
                {!record.tasks.length && <p>本项目没有任务记录。</p>}
                {record.tasks.map(task => <details key={task.id} open={selected === task.id}
                    onToggle={e => {
                        if (e.currentTarget.open) setSelected(task.id)
                        else setSelected(old => old === task.id ? '' : old)
                    }}>
                    <summary>{task.text}<small>{date(task.createdAt)} · {stages[task.stage]}</small></summary>
                    {selected === task.id && <>
                    {task.feedback && <p>修改要求　{task.feedback}</p>}
                    {task.steps.map((step, i) => <section key={i}>
                        <strong>{step.id || i + 1} · {step.name}</strong>
                        {step.goal && <p>{step.goal}</p>}
                        {step.acceptance && <p>验收条件　{step.acceptance}</p>}
                        {step.result && <p>{step.result}</p>}
                        {step.artifactRef && <Artifact projectId={record.projectId} archiveId={record.id} task={task} step={step}/>}
                        {step.error && <p>{step.error}</p>}
                    </section>)}
                    {task.result && <section><strong>交付结果</strong><p>{task.result}</p></section>}
                    {task.error && <p>{task.error}</p>}
                    {task.reviewNote && <p>验收反馈　{task.reviewNote}</p>}
                    {task.events?.map((e, i) => <small key={i}>{date(e.at)}　{e.text}</small>)}
                    <TaskActivity task={task} active status={stages[task.stage]} />
                    </>}
                </details>)}
            </>}
        </div>
    </Modal>
}
