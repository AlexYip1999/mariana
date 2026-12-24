// Adapted from Rowboat's project-task-conversation.tsx (Apache-2.0).
// Proposals, deliveries and acceptance remain separate steps in Mariana.
import { feedbackKey, keepDraft, useDraft } from './drafts'
import { useLayoutEffect, useState } from 'react'
import { Activity, Check, ChevronDown, ClipboardCheck, FileText, History, Sparkles } from 'lucide-react'
import { Subteam, engineLabel } from './Subteam'
import { type Project, type Task } from './model'
import { NativeReceipts } from './NativeDelegation'
import { stepState } from './useProgress'
import { Delivery, PreviewButton, CopyButton } from './MessageBody'

export type AutoActions = {
    busy: boolean
    onApprove: () => void
    onCancel: () => void
    onReview: (decision: 'accept' | 'rework', feedback: string) => void
    onRevise: (feedback: string) => void
}

type Step = Task['steps'][number]
const statuses = {
    pending: '待执行', running: '执行中', succeeded: '已交付', failed: '执行失败',
    cancelled: '已取消', rejected: '拒绝交付', reported: '已反馈',
}

export function statusOf(task: Task, step: Step) {
    if (task.stage === 'pending') return '拟议'
    const state = stepState(step)
    if (task.stage === 'withdrawn' && state === 'pending') return '已撤回'
    if (state === 'pending' && step.after?.some(id => !task.steps.some(s => s.id === id && s.status === 'succeeded'))) {
        return '等待前置交付'
    }
    return statuses[state]
}

export function StepDetails({ step, project }: { step: Step; project: Project }) {
    const group = project.groups.find(g => g.id === step.groupId)
    return <dl className="auto-step-details">
        <div><dt>承接岗位</dt><dd>{group && group.name + ' · '}{step.name} · {engineLabel(step)}
            {step.nativeTeam && ' · 原生子 Agent × 2'}</dd></div>
        <div><dt>分派依据</dt><dd>{step.reason}</dd></div>
        <div><dt>前置交付</dt><dd>{step.after?.length ? step.after.join('、') : '批准后即可执行'}</dd></div>
        <div><dt>验收条件</dt><dd>{step.acceptance}</dd></div>
        {step.result && <div><dt>{step.engine === 'offline' ? '模拟交付' : '执行回报'}</dt><dd>
            <p className="message-evidence">{step.engine === 'offline' ? step.result.replace(/^simulated:/, '') : step.result}</p>
            <PreviewButton text={step.result} name="工单交付"/>
        </dd></div>}
        {step.error && <div><dt>中断原因</dt><dd role="alert">{step.error}</dd></div>}
    </dl>
}

type Comment = { revision?: string; review: boolean; text: string }
function Feedback({ task, review, busy, onReview, onRevise }: AutoActions & { review: boolean; task: Task }) {
    const key = feedbackKey(task.id)
    const saved = useDraft<Comment>(key)
    const draft = saved?.revision === task.revision && saved?.review === review ? saved.text : ''
    function setDraft(text: string) {
        keepDraft(key, text ? { text, review, revision: task.revision } : undefined)
    }
    const comment = draft.trim()
    const tooLong = new TextEncoder().encode(comment).length > 2048
    const label = review ? '验收反馈' : '修改意见'
    return <div className="auto-feedback">
        <label>{label}<textarea aria-label={label} rows={2} value={draft} disabled={busy}
            onChange={event => setDraft(event.target.value)}
            placeholder={review ? '还需改进什么？退回时请填写，验收通过时可选。' : '例如「D1 改派给开发工程师」或「补充边界测试」'} />
        </label>
        {tooLong && <p role="alert">反馈不能超过 2048 个 UTF-8 字节。</p>}
        <small>修改后将生成新方案，重新批准后会执行新版全部工单。</small>
        <footer>
            {review && <button type="button" className="btn primary" disabled={busy || tooLong}
                onClick={() => onReview('accept', comment)}><Check size={14} />验收通过</button>}
            <button type="button" className="btn" disabled={busy || !comment || tooLong}
                onClick={() => review ? onReview('rework', comment) : onRevise(comment)}>
                {review ? '退回修改' : '重新拟单'}
            </button>
        </footer>
    </div>
}

function Timeline({ task, inline }: { task: Task; inline?: boolean }) {
    if (!task.events?.length) return null
    const events = <ol>{task.events.map((event, i) => <li key={i} data-event={event.type}>
        <time dateTime={event.at} title={new Date(event.at).toLocaleString('zh-CN')}>
            {new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })}
        </time>
        <span>{event.text}</span>
    </li>)}</ol>
    if (inline) return <details className="auto-history" aria-label="事件记录">
        <summary><History size={14}/>事件记录 · {task.events.length} 条<ChevronDown size={14}/></summary>
        {events}
    </details>
    return <section className="project-task-card auto-history" aria-label="事件记录">
        <header><History size={16}/><h2>事件记录</h2><small>{task.events.length} 条</small></header>
        {events}
    </section>
}

export function AutoPlan(props: AutoActions & { task: Task; project: Project; inline?: boolean }) {
    const { project, task, busy, onApprove, onCancel, inline } = props
    const saved = useDraft<Comment>(feedbackKey(task.id))
    const [editing, setEdit] = useState<string>()
    const old = saved && (saved.revision !== task.revision || saved.review !== (task.stage === 'review') ||
        !!task.nextId || !['review', 'pending', 'failed', 'rejected'].includes(task.stage))
    const historyKey = 'unsent/' + task.id
    const history = useDraft<Comment[]>(historyKey)
    // Keep an unsubmitted note separate when a second window advances this task.
    // The active feedback field must start empty and can never submit the old text.
    useLayoutEffect(() => {
        if (!old || !saved) return
        keepDraft(historyKey, [...(history ?? []), saved])
        keepDraft(feedbackKey(task.id))
        setEdit(undefined)
    }, [old, saved, historyKey, task.id, history])
    function forget(index: number) {
        const remaining = history?.filter((_, i) => index !== i)
        keepDraft(historyKey, remaining?.length ? remaining : undefined)
    }
    const edit = editing === task.id || (!!saved && !old)
    const planning = task.stage === 'planning'
    const pending = task.stage === 'pending'
    const review = task.stage === 'review'
    const canRevise = !task.nextId && (pending || task.stage === 'failed' || task.stage === 'rejected')
    const owner = task.planner
    const simulated = task.steps.some(step => step.engine === 'offline')
    const Intro = inline ? 'div' : 'article'
    return <>
        {history?.map((note, index) => <aside key={index} className="auto-feedback previous-note">
            <strong>状态已变化，以下意见未提交</strong>
            <p>{note.text}</p>
            <footer>
                <CopyButton label="复制旧意见" text={note.text}/>
                {(pending || review) && <button type="button" className="btn" disabled={busy || !!saved}
                    onClick={() => {
                        keepDraft(feedbackKey(task.id), { text: note.text, review, revision: task.revision })
                        if (pending) setEdit(task.id)
                        forget(index)
                    }}>{review ? '转入验收反馈' : '转入修改意见'}</button>}
                <button type="button" className="btn" disabled={busy} onClick={() => forget(index)}>丢弃旧意见</button>
            </footer>
        </aside>)}
        {(!inline || planning || task.error) && <Intro className="org-task-message auto-intro">
            {!inline && <header><Sparkles size={14}/><strong>{owner?.name || '本地助理'}</strong>
                <small>{owner && owner.engine !== 'offline' ? engineLabel(owner) : '本机规则匹配'}</small>
            </header>}
            {!inline && task.feedback && <p className="auto-comment">{task.parentId ? '修改要求' : '反馈'} · {task.feedback}</p>}
            {planning && <p role="status"><Activity size={15}/>正在分析任务目标、工作组和岗位能力…</p>}
            {task.error && <p role="alert">{task.error}</p>}
        </Intro>}
        {!!task.steps.length && <section className="project-task-card auto-proposal" aria-label="开工方案">
            <header><FileText size={16}/><h2>开工方案</h2><small>{task.steps.length} 张工单</small></header>
            <ol>{task.steps.map(step => <li key={step.id}>
                <details>
                    <summary>
                        <ChevronDown size={13}/><strong>{step.id} · {step.goal}</strong>
                        <small>{step.name}{step.nativeTeam && ' · 子 Agent × 2'}
                            <span data-state={stepState(step)}>{statusOf(task, step)}</span></small>
                    </summary>
                    <StepDetails project={project} step={step}/>
                </details>
                <Subteam record={step} />
                <NativeReceipts ids={step.children}/>
            </li>)}</ol>
            {pending && (task.stale ? <p role="alert">此方案的分派依据已过期。请点击「提出修改」，按当前岗位能力重新拟单。</p>
                : <small>展开工单可检查分派依据、依赖和验收条件。</small>)}
            {simulated && <small>离线岗位仅模拟交接，不产生模型交付。</small>}
            {(pending || task.stage === 'running') && <footer>
                {pending && <button type="button" className="btn primary" disabled={busy || edit || task.stale} onClick={onApprove}>
                    <Check size={14} />批准并开工
                </button>}
                {canRevise && <button type="button" className="btn" aria-expanded={edit} onClick={() => {
                        if (edit) keepDraft(feedbackKey(task.id))
                        setEdit(edit ? undefined : task.id)
                    }}
                    disabled={busy}>{edit ? '取消修改' : '提出修改'}</button>}
                <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>撤回任务</button>
            </footer>}
            {pending && edit && !old && <Feedback {...props} review={false}/>}
        </section>}
        {planning && <button type="button" className="btn" disabled={busy} onClick={onCancel}>撤回任务</button>}
        {canRevise && !pending && !old && <section className="project-task-card">
            <header><FileText size={16}/><h2>调整方案</h2></header>
            <Feedback {...props} review={false}/>
        </section>}
        {(review || task.result) && <section className="project-task-card auto-delivery" aria-label="最终交付">
            <header><ClipboardCheck size={16} /><h2>{review ? '最终交付 · 待验收'
                : task.stage === 'done' ? '已验收的交付' : task.stage === 'rejected' && task.nextId ? '已退回修改' : '执行回报'}</h2></header>
            {task.result && <Delivery text={task.result} simulated={task.steps.every(s => s.engine === 'offline')}/> }
            {task.reviewNote && <p className="task-output">验收反馈 · {task.reviewNote}</p>}
            {review && <Feedback {...props} review/>}
        </section>}
        <Timeline task={task} inline={inline}/>
    </>
}
