// Adapted from Rowboat's project-task-conversation.tsx (Apache-2.0).
// Proposals, deliveries and acceptance remain separate steps in Mariana.
import { feedbackKey, keepDraft, useDraft } from './drafts'
import { useLayoutEffect, useState } from 'react'
import { Activity, Check, ChevronDown, ClipboardCheck, FileText, History, Sparkles } from 'lucide-react'
import { Subteam, engineLabel } from './Subteam'
import { hubRequest, type Project, type Task } from './model'
import { NativeReceipts } from './NativeDelegation'
import { stepState } from './useProgress'
import { Delivery, PreviewButton, CopyButton } from './MessageBody'
import { SaveWorkflow } from './Workflows'

export type AutoActions = {
    onSaveWorkflow?: (fields: Record<string, unknown>) => void
    busy: boolean
    onApprove: () => void
    onSessionApprove?: (pin: string) => void
    onClearRoles?: () => void
    onCancel: () => void
    onReview: (decision: 'accept' | 'rework', feedback: string) => void
    onRevise: (feedback: string) => void
    onNodeReview?: (stepId: string, decision: 'accept' | 'reject', feedback: string) => void
    onReworkPartial?: (targetIds: string[], feedback: string) => void
    onContinue?: () => void
    onRecheck?: (id: string) => void
    onRollback?: (id: string, sourceTaskId: string) => void
}

type Step = Task['steps'][number]
const outcomes: Record<string, string> = {
    passed: '通过', failed: '失败', pending: '待批准', running: '执行中', succeeded: '已交付',
    rejected: '已退回', timeout: '超时', error: '验收异常', interrupted: '已中断',
    cancelled: '已取消', withdrawn: '已撤回', waiting: '待审阅', waiting_review: '待审阅',
    clarification_required: '待澄清', review: '待验收', returned: '已退回',
}
const statuses = {
    pending: '待执行', running: '执行中', waiting_review: '待人工审阅', succeeded: '已交付', failed: '执行失败',
    cancelled: '已取消', rejected: '拒绝交付', reported: '已反馈',
}

export function statusOf(task: Task, step: Step) {
    if (task.stage === 'pending') return step.reused ? '复用上版' : step.status === 'succeeded' ? '已验收' : '拟议'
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
            {step.nativeTeam && ' · 原生子 Agent × 2'}{step.reused && ' · 复用上版交付'}{step.humanGate && ' · 人工审阅点'}</dd></div>
        <div><dt>分派依据</dt><dd>{step.reason}</dd></div>
        {step.module && <div><dt>负责模块</dt><dd>{step.module}</dd></div>}
        {step.roleRun && <div><dt>岗位上下文</dt><dd>{step.roleRun.mode === 'continue'
            ? '沿用 ' + step.roleRun.turns + ' 次已验收交付'
            : step.roleRun.mode === 'checkpoint' ? '已整理 · 仅带上次合格交付' : '新建独立会话'}</dd></div>}
        {step.lesson && <div><dt>随本岗发送的经验</dt><dd>{step.lesson}</dd></div>}
        <div><dt>前置交付</dt><dd>{step.after?.length ? step.after.join('、') : '批准后即可执行'}</dd></div>
        {step.inputs && step.after?.filter(id => !step.inputs?.some(input => input.from === id))
            .map(id => <div key={id}><dt>仅等待完成</dt><dd>{id} · 不接收交付内容</dd></div>)}
        <div><dt>验收条件</dt><dd>{step.acceptance}</dd></div>
        {step.inputs?.map(input => <div key={input.from}><dt>获准接收</dt><dd>{input.from} · {input.fields.join('、')}</dd></div>)}
        {step.exports?.map(grant => <div key={grant.to}><dt>允许转交</dt><dd>{grant.to} · {grant.fields.join('、')}</dd></div>)}
        {step.verifier && <div><dt>独立验收</dt><dd>{step.verifier.id} · v{step.verifier.version}</dd></div>}
        {step.verification && <div><dt>校验结果</dt><dd>{step.verification.verifierId}
            {step.verification.verifierVersion ? '@' + step.verification.verifierVersion : ''} · {outcomes[step.verification.status]}
            {step.verification.summary ? ' · ' + step.verification.summary : ''}</dd></div>}
        {step.result && <div><dt>{step.engine === 'offline' ? '模拟交付' : '执行汇报'}</dt><dd>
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

function ClarificationCard({ task, busy, onRevise }: { task: Task; busy: boolean; onRevise: (feedback: string) => void }) {
    const [answer, setAnswer] = useState('')
    const trimmed = answer.trim()
    const tooLong = new TextEncoder().encode(trimmed).length > 2048
    const questions = task.clarification?.questions ?? task.questions ?? []
    return <section className="project-task-card auto-clarification" aria-label="需要补充澄清">
        <header><Sparkles size={16}/><h2>需要补充澄清</h2><small>{questions.length} 个问题</small></header>
        {task.clarification?.reason && <p className="auto-comment">{task.clarification.reason}</p>}
        {!!questions.length && <ol className="auto-clarification-list">
            {questions.map((q, i) => <li key={i}>{q}</li>)}
        </ol>}
        {!task.nextId && <div className="auto-feedback">
            <label>补充说明<textarea aria-label="补充说明" rows={3} value={answer} disabled={busy}
                onChange={event => setAnswer(event.target.value)}
                placeholder="请针对以上问题补充目标、约束或数据口径，提交后将重新拟单。" />
            </label>
            {tooLong && <p role="alert">补充说明不能超过 2048 个 UTF-8 字节。</p>}
            <footer>
                <button type="button" className="btn primary" disabled={busy || !trimmed || tooLong}
                    onClick={() => onRevise(trimmed)}>提交澄清并重新拟单</button>
            </footer>
        </div>}
    </section>
}

function NodeReviewCard({ project, task, busy, onNodeReview }: {
    project: Project; task: Task; busy: boolean
    onNodeReview: (stepId: string, decision: 'accept' | 'reject', feedback: string) => void
}) {
    const waiting = task.steps.filter(s => s.status === 'waiting_review' && s.id)
    const [notes, setNotes] = useState<Record<string, string>>({})
    if (!waiting.length) return null
    return <section className="project-task-card auto-node-review" aria-label="节点人工审阅">
        <header><ClipboardCheck size={16}/><h2>节点人工审阅</h2><small>{waiting.length} 个待审阅</small></header>
        {waiting.map(step => {
            const id = step.id!
            const note = (notes[id] ?? '').trim()
            const tooLong = new TextEncoder().encode(note).length > 2048
            return <div key={id} className="auto-node-review-item">
                <strong>{id} · {step.name}</strong>
                {step.goal && <p>{step.goal}</p>}
                {step.acceptance && <p>请核对验收条件：{step.acceptance}</p>}
                {step.exports?.map(grant => <p key={grant.to}>通过后允许转交给 {grant.to}：{grant.fields.join('、')}</p>)}
                {step.result && <Delivery text={step.result} simulated={step.engine === 'offline'} />}
                {step.artifactRef && <Artifact projectId={project.id} task={task} step={step}/>}
                <div className="auto-feedback">
                    <label>{id} 审阅意见<textarea aria-label={id + ' 审阅意见'} rows={2} value={notes[id] ?? ''} disabled={busy}
                        onChange={event => setNotes({ ...notes, [id]: event.target.value })}
                        placeholder="通过时可选填写意见；退回时请说明原因。" />
                    </label>
                    {tooLong && <p role="alert">审阅意见不能超过 2048 个 UTF-8 字节。</p>}
                    <footer>
                        <button type="button" className="btn primary" disabled={busy || tooLong}
                            onClick={() => onNodeReview(id, 'accept', note)}><Check size={14}/>通过并继续</button>
                        <button type="button" className="btn" disabled={busy || !note || tooLong}
                            onClick={() => onNodeReview(id, 'reject', note)}>退回此节点</button>
                    </footer>
                </div>
            </div>
        })}
    </section>
}

function PartialReworkCard({ task, busy, onReworkPartial }: {
    task: Task; busy: boolean
    onReworkPartial: (targetIds: string[], feedback: string) => void
}) {
    const candidates = task.steps.filter(s => !!s.id)
    const [selected, setSelected] = useState<string[]>([])
    const impacted = new Set(selected)
    for (const s of candidates) {
        if (!s.reused && s.verification?.status !== 'passed' || s.after?.some(id => impacted.has(id))) impacted.add(s.id!)
    }
    const [feedback, setFeedback] = useState('')
    const trimmed = feedback.trim()
    const tooLong = new TextEncoder().encode(trimmed).length > 2048
    if (!candidates.length) return null
    function toggle(id: string) {
        setSelected(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id])
    }
    return <details className="auto-partial-rework">
        <summary><ChevronDown size={13}/>仅返工指定节点（保留已验收节点）</summary>
        <div className="auto-partial-targets">
            {candidates.map(step => {
                const id = step.id!
                return <label key={id}>
                    <input type="checkbox" checked={selected.includes(id)} disabled={busy} onChange={() => toggle(id)} />
                    <span>{id} · {step.name}</span>
                </label>
            })}
        </div>
        <div className="auto-feedback">
            {!!selected.length && <small>预计重跑 {[...impacted].join('、')}，提交后核对实际范围再批准。</small>}
            <label>局部返工意见<textarea aria-label="局部返工意见" rows={2} value={feedback} disabled={busy}
                onChange={event => setFeedback(event.target.value)}
                placeholder="说明需要返工的具体问题，上游已通过节点将直接复用。" />
            </label>
            {tooLong && <p role="alert">返工意见不能超过 2048 个 UTF-8 字节。</p>}
            <footer>
                <button type="button" className="btn" disabled={busy || !selected.length || !trimmed || tooLong}
                    onClick={() => onReworkPartial(selected, trimmed)}>发起局部返工</button>
            </footer>
        </div>
    </details>
}

export function Artifact({ projectId, task, step, archiveId }: { projectId: string; task: Task; step: Step; archiveId?: string }) {
    const [body, setBody] = useState('')
    const [error, setError] = useState('')
    async function open() {
        try {
            const result = await hubRequest<{ content: string }>('project.artifact', {
                projectId, archiveId, taskId: task.id, stepId: step.id, artifactRef: step.artifactRef,
            })
            setBody(result.content)
            setError('')
        } catch (err) { setError(err instanceof Error ? err.message : '读取失败') }
    }
    return <div>
        <button type="button" className="btn" onClick={() => body ? setBody('') : void open()}>
            {body ? '收起完整产物' : '查看完整产物'} · {step.artifactBytes} B
        </button>
        {error && <p role="alert">{error}</p>}
        {body && <><pre className="auto-artifact">{body}</pre><CopyButton label="复制完整产物" text={body}/></>}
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
    const { project, task, busy, onApprove, onCancel, onNodeReview, onReworkPartial, inline } = props
    const saved = useDraft<Comment>(feedbackKey(task.id))
    const [editing, setEdit] = useState<string>()
    const offer = task.roleOffer
    const [rolePin, setRolePin] = useState(offer?.pin)
    const useRoles = !!offer && offer.pin === rolePin
    const pending = task.stage === 'pending'
    const review = task.stage === 'review'
    const canComment = !task.nextId && (review || pending || task.stage === 'failed' || task.stage === 'rejected' ||
        task.stage === 'verification_error' || !!task.stale)
    const canRevise = canComment && !review
    const old = saved && (!canComment || saved.revision !== task.revision || saved.review !== review)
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
    const clarifying = task.stage === 'clarification_required'
    const waitingNodeReview = task.stage === 'waiting_human_review'
    const canPartialRework = !!onReworkPartial && !task.nextId && ['review', 'failed', 'rejected', 'waiting_human_review'].includes(task.stage) && task.steps.length > 0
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
        {clarifying && <ClarificationCard task={task} busy={busy} onRevise={props.onRevise} />}
        {task.rationale && <p className="auto-comment">分工依据 · {task.rationale}</p>}
        {task.workflow && <p className="auto-comment">工作流 · {({ reuse: '复用', derive: '派生', compose: '重编排' })[task.workflow.mode]}
            {' · ' + task.workflow.sources.map(source => source.name + ' v' + source.version).join('、')} · 本地拟单</p>}
        {task.steps.some(step => step.lesson) && pending && <p className="auto-comment">本次将附带所选岗位经验，批准前请逐项核对。</p>}
        {task.sharedContract && <details className="auto-history auto-contract" open={pending || task.stage === 'contract_ready'}>
            <summary>公共契约 · {task.sharedContract.version}</summary>
            <pre className="auto-artifact">{task.sharedContract.content}</pre>
        </details>}
        {task.stage === 'contract_ready' && <button type="button" className="btn primary" disabled={busy}
            onClick={props.onContinue}>按契约拟定下游方案</button>}
        {waitingNodeReview && onNodeReview && <NodeReviewCard project={project} task={task} busy={busy || !!task.stale} onNodeReview={onNodeReview} />}
        {task.stale && waitingNodeReview && <p role="alert">岗位或授权已变化，请重新拟单。</p>}
        {(clarifying || waitingNodeReview || task.stage === 'verification_error' || task.stage === 'contract_ready') &&
            <button type="button" className="btn" disabled={busy} onClick={onCancel}>撤回任务</button>}
        {!!task.steps.length && <section className="project-task-card auto-proposal" aria-label="开工方案">
            <header><FileText size={16}/><h2>开工方案</h2><small>{task.steps.length} 张工单{task.reworkScope ? ` · 重跑 ${task.reworkScope.rerunIds.length} / 复用 ${task.reworkScope.reusedIds.length}` : ''}</small></header>
            <ol>{task.steps.map(step => <li key={step.id}>
                <details open={(pending && !!step.lesson) || step.verification?.status === 'error' || undefined}>
                    <summary>
                        <ChevronDown size={13}/><strong>{step.id} · {step.goal}</strong>
                        <small>{step.name}{step.nativeTeam && ' · 子 Agent × 2'}
                            <span data-state={stepState(step)}>{statusOf(task, step)}</span></small>
                    </summary>
                    <StepDetails project={project} step={step}/>
                    {step.artifactRef && <Artifact projectId={project.id} task={task} step={step}/>}
                    {step.verification?.status === 'error' && task.stage === 'verification_error' &&
                        <button type="button" className="btn" disabled={busy} onClick={() => props.onRecheck?.(step.id!)}>仅重验此产物</button>}
                    {task.parentId && !task.nextId && ['review','done','failed','rejected'].includes(task.stage) &&
                        project.tasks.filter(t => t.rootTaskId === task.rootTaskId && t.id !== task.id &&
                            t.steps.some(s => s.nodeId === step.nodeId && s.attemptId !== step.attemptId &&
                                s.verification?.status === 'passed')).map(t =>
                            <button type="button" className="btn" key={t.id} disabled={busy}
                                onClick={() => props.onRollback?.(step.id!, t.id)}>回滚到 {new Date(t.createdAt).toLocaleString('zh-CN')}</button>)}
                </details>
                <Subteam record={step} />
                <NativeReceipts ids={step.children}/>
            </li>)}</ol>
            {pending && (task.stale ? <p role="alert">此方案的分派依据已过期。请点击「提出修改」，按当前岗位能力重新拟单。</p>
                : <small>展开工单可检查分派依据、依赖和验收条件。</small>)}
            {simulated && <small>离线岗位仅模拟交接，不产生模型交付。</small>}
            {pending && offer && props.onSessionApprove && <div className="auto-feedback">
                <label><input type="checkbox" checked={useRoles} disabled={busy || task.stale}
                    onChange={event => setRolePin(event.target.checked ? offer.pin : undefined)}/>
                    启用本次岗位会话复用</label>
                <small>默认复用同一项目和主会话中已通过整单验收的岗位上下文。取消勾选后，本单独立执行并清除相关岗位的临时记忆。</small>
                {rolePin && !useRoles && <small role="status">复用来源已变化，请核对后重新勾选。</small>}
                {offer.sources.map(source => {
                    const old = project.tasks.find(item => item.id === source.taskId)
                    const prior = old?.steps.find(step => step.id === source.stepId)
                    return <details key={source.id}>
                        <summary>{source.id} · {source.name} · {source.sleeping ? '已休眠' : source.turns + ' 次已验收'}
                            {' · 约 ' + Math.ceil(source.bytes / 1024) + ' KiB'}</summary>
                        <p>{old?.text}</p>
                        {prior?.result && <pre className="auto-artifact">{prior.result}</pre>}
                    </details>
                })}
                {offer.sources.length > 0 && <small>上下文较大或空闲后会重新启动，只带本岗最近一次合格交付（最多 4 KiB，超限不带）。资料或权限有变化时从空会话开始。</small>}
            </div>}
            {(task.hasRoleMemory || !!offer?.sources.length) && props.onClearRoles &&
                <button className="btn ghost" type="button" disabled={busy} onClick={props.onClearRoles}>清理本会话岗位记忆</button>}
            {(pending || task.stage === 'running') && <footer>
                {pending && <button type="button" className="btn primary" disabled={busy || edit || task.stale}
                    onClick={() => useRoles && props.onSessionApprove ? props.onSessionApprove(offer.pin) : onApprove()}>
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
            {canPartialRework && !review && <PartialReworkCard task={task} busy={busy} onReworkPartial={onReworkPartial!} />}
        </section>}
        {planning && <button type="button" className="btn" disabled={busy} onClick={onCancel}>撤回任务</button>}
        {canRevise && !pending && !old && <section className="project-task-card">
            <header><FileText size={16}/><h2>调整方案</h2></header>
            <Feedback {...props} review={false}/>
        </section>}
        {!!task.observations?.length && <details className="auto-history">
            <summary>调用记录 · {task.observations.length}</summary>
            {task.observations.map(o => <p key={o.attemptId}>{o.order || '拟单'}
                {o.phase === 'child' ? ' 子任务' : o.phase === 'child_rework' ? ' 子任务返工' : ''} · {o.engine} · {outcomes[o.status] ?? o.status} ·
                {o.durationMs == null ? '耗时未知' : o.durationMs + ' ms'} · 用量 {o.usage ?? '未知'}
                {o.requestedModel && ' · 请求模型 ' + o.requestedModel}
                {o.engine !== 'offline' && ' · 实际模型 ' + (o.actualModel || '未知')}
                {o.verification && ' · 验收 ' + (outcomes[o.verification] ?? o.verification)}</p>)}
        </details>}
        {task.storage && (task.storage.projectWarning || task.storage.globalWarning) &&
            <p role="alert">产物空间已达 80%，项目剩余 {task.storage.projectLimit - task.storage.projectUsed} B，
                全局剩余 {task.storage.globalLimit - task.storage.globalUsed} B。</p>}
        {(review || task.result) && <section className="project-task-card auto-delivery" aria-label="最终交付">
            <header><ClipboardCheck size={16} /><h2>{review ? '最终交付 · 待验收'
                : task.stage === 'done' ? '已验收的交付' : task.stage === 'rejected' && task.nextId ? '已退回修改' : '执行汇报'}</h2></header>
            {task.result && <Delivery text={task.result} simulated={task.steps.every(s => s.engine === 'offline')}/> }
            {task.reviewNote && <p className="task-output">验收反馈 · {task.reviewNote}</p>}
            {review && <Feedback {...props} review/>}
            {review && canPartialRework && <PartialReworkCard task={task} busy={busy} onReworkPartial={onReworkPartial!} />}
        </section>}
        {task.stage === 'done' && props.onSaveWorkflow && <SaveWorkflow project={project} task={task}
            busy={busy} onSave={props.onSaveWorkflow} />}
        <Timeline task={task} inline={inline}/>
    </>
}
