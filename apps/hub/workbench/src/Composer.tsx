import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUp, ArrowUpRight, Paperclip, Square, UsersRound, X } from 'lucide-react'
import { roster } from './Conversation'
import { engines, type Engine, type Group, type Project, type WorkflowChoice } from './model'
import { WorkflowPicker } from './Workflows'
import './Composer.css'

export type Draft = { team: boolean; personal: string; goal: string; projectId: string; groupId: string }

export function blankDraft(): Draft {
    return { team: false, personal: '', goal: '', projectId: '', groupId: '' }
}

type Props = {
    draft: Draft
    change: (draft: Draft) => void
    projects: Project[]
    engine: Engine
    subteamSize?: number
    autonomous?: boolean
    supportsAutonomy?: boolean
    nativeTeam?: boolean
    supportsNativeTeam: boolean
    busy: boolean
    invalid?: boolean
    pending: boolean
    acp: boolean
    onSend: (text: string) => void
    onCancel: () => void
    onPlan: (project: Project, group: Group, text: string, workflow?: WorkflowChoice) => void
    onWorkflowState: (project: Project, group: Group, fields: Record<string, unknown>) => void
    onManage: (path?: string) => void
}

function groupOptions(project: Project) {
    // The same group name may exist in different branches. Parents precede children.
    const paths = new Map<string, string>()
    return project.groups.map(group => {
        const parent = group.parentId && paths.get(group.parentId)
        const path = parent ? parent + ' / ' + group.name : group.name
        if (group.parentId) paths.set(group.id, path)
        return <option key={group.id} value={group.id}>{group.parentId ? path : '整个项目'}</option>
    })
}

function FilePreview({ file, value, close, insert }: {
    file: File; value: string; close: () => void; insert: (text: string) => void
}) {
    const dialog = useRef<HTMLDialogElement>(null)
    const [text, read] = useState('')
    const body = useRef<HTMLPreElement>(null)
    const [selection, select] = useState('')
    useLayoutEffect(() => {
        const changed = () => {
            const range = window.getSelection()
            select(range && body.current?.contains(range.anchorNode) && body.current.contains(range.focusNode)
                ? range.toString() : '')
        }
        document.addEventListener('selectionchange', changed)
        return () => document.removeEventListener('selectionchange', changed)
    }, [])
    const [error, fail] = useState('')
    useLayoutEffect(() => {
        const node = dialog.current!
        node.showModal()
        if (file.size > 256 * 1024) fail('请选择不超过 256 KiB 的文本文件。')
        else if (!file.size) fail('文件为空。')
        else void file.arrayBuffer().then(data => {
            const content = new TextDecoder('utf-8', { fatal: true }).decode(data)
            if (content.includes('\0')) throw new Error()
            read(content)
        }).catch(() => fail('文件无法读取，请选择 UTF-8 文本文件。'))
        return () => node.close()
    }, [file])
    const bytes = (s: string) => new TextEncoder().encode(s).length
    const prefix = value + (value ? '\n\n' : '')
    const next = prefix + text
    const partial = prefix + selection
    const used = bytes(prefix)
    const total = bytes(selection ? partial : next)
    const large = bytes(next) > 8192
    return createPortal(<dialog ref={dialog} className="workbench-dialog desktop-file" aria-label="本地文件预览" onCancel={close}>
        <header><strong>{file.name}</strong><button type="button" aria-label="关闭文件预览" onClick={close}><X size={16}/></button></header>
        {error ? <p role="alert">{error}</p> : <pre ref={body} tabIndex={0}>{text}</pre>}
        {!error && <>
            <p>草稿及分隔符 {used} 字节 · 可插入 {Math.max(0, 8192-used)} 字节
                {selection ? ' · 已选 ' + bytes(selection) + ' 字节' : ' · 全文 ' + bytes(text) + ' 字节'}</p>
            {total > 8192 ? <p role="alert">超过 8192 字节上限 {total - 8192} 字节，请选取更短的片段。</p> :
                <p>只在本机预览。插入后可继续编辑，发送时才会提交内容。</p>}
        </>}
        <footer><button type="button" className="btn" onClick={close}>取消</button>
            {(large || selection) && <button type="button" className="btn primary"
                disabled={!selection || total > 8192} onMouseDown={e => e.preventDefault()}
                onClick={() => { insert(partial); close() }}>插入选中内容</button>}
            <button type="button" className={large || selection ? 'btn' : 'btn primary'} disabled={!text || large}
                onClick={() => { insert(next); close() }}>插入草稿</button></footer>
    </dialog>, document.body)
}

export function teamTarget(projects: Project[], { projectId, groupId }: Draft) {
    // Only a new draft can use a default. A removed target must be reselected.
    const project = projectId ? projects.find(item => item.id === projectId)
        : projects.find(item => item.members.length) ?? projects[0]
    const group = project?.groups.find(item => groupId ? item.id === groupId : !item.parentId)
    const target = { projectId: project?.id ?? projectId, groupId: group?.id ?? groupId }
    return { project, group, target }
}

export function Composer({ draft, change, projects, engine, nativeTeam, subteamSize, supportsNativeTeam,
    autonomous, supportsAutonomy, busy, invalid, pending, acp, onSend, onCancel, onPlan, onManage, onWorkflowState }: Props) {
    const { team } = draft
    const value = team ? draft.goal : draft.personal
    const input = useRef<HTMLTextAreaElement>(null)
    const previous = useRef({ team, value })
    const file = useRef<HTMLInputElement>(null)
    const [preview, setPreview] = useState<File>()
    useLayoutEffect(() => {
        // Keep the same input focused after switching modes or inserting a quote.
        if (previous.current.team !== team || (value && previous.current.value !== value && input.current !== document.activeElement)) {
            input.current?.focus()
        }
        previous.current = { team, value }
    }, [team, value])

    const { project, group, target } = teamTarget(projects, draft)
    const role = group?.parentId ? '组长' : '项目助理'
    const seats = team && project && group ? roster(project, group) : undefined
    const lead = group?.leadId ? seats?.get(group.leadId)?.member : undefined
    const planner = lead?.engine ?? 'offline'
    const issue = !projects.length ? '请先创建项目' : !project ? '请重新选择项目' : !group ? '请重新选择工作组'
        : !seats?.size ? '请为当前组或下属组添加成员'
        : planner !== 'offline' && !acp ? engines[planner] + ' 需要启用 ACP' : ''
    const text = value.trim()
    const tooLong = new TextEncoder().encode(text).length > 8192
    const unavailable = autonomous && !supportsAutonomy ? '当前宿主不支持自主派工，请在 Agent 库关闭或更新宿主。'
        : nativeTeam && (!supportsNativeTeam || engine === 'offline') ? '当前宿主不支持原生子 Agent，请在 Agent 库关闭协作。' : ''
    const ready = !!text && !busy && !invalid && !tooLong && (team ? !issue : !pending && !unavailable && (engine === 'offline' || acp))
    // A goal may predate the first project. Pin its destination as soon as
    // the composer can display it, before the project list can be reordered.
    useLayoutEffect(() => {
        if (team && draft.goal && !draft.projectId && project) change({ ...draft, ...target })
    }, [team, draft, project, target, change])

    return <form className="solo-prompt" onDragOver={event => {
        if (window.marianaDesktop && event.dataTransfer.types.includes('Files')) event.preventDefault()
    }} onDrop={event => {
        if (!window.marianaDesktop || !event.dataTransfer.files.length) return
        event.preventDefault()
        if (!busy) setPreview(event.dataTransfer.files[0])
    }} onSubmit={event => {
        event.preventDefault()
        if (!ready) return
        if (!team) onSend(text)
        else if (project && group) onPlan(project, group, text)
    }}>
        {team && <div className="composer-target">
            {projects.length > 0 && <div className="composer-selects">
                <label>项目<select aria-label="项目" value={project?.id ?? ''} disabled={busy}
                    onChange={event => change({ ...draft, projectId: event.target.value, groupId: '' })}>
                    {!project && <option value="" disabled>选择项目</option>}
                    {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select></label>
                <label>工作组<select aria-label="工作组" value={group?.id ?? ''} disabled={busy || !project}
                    onChange={event => change({ ...draft, projectId: target.projectId, groupId: event.target.value })}>
                    {!group && <option value="" disabled>选择工作组</option>}
                    {project && groupOptions(project)}
                </select></label>
            </div>}
            <div className="composer-scope" aria-live="polite">
                <UsersRound size={14} />
                {issue ? <><span>{issue}</span>
                    <button type="button" disabled={busy} onClick={() =>
                        onManage(project && group ? project.id + '/' + group.id : project?.id)}>组织管理<ArrowUpRight size={14} /></button></>
                    : <><span>{role}{lead && lead.name !== role && ' · ' + lead.name} · {engines[planner]}</span>
                        <span>{seats?.size} 人可用</span></>}
            </div>
        </div>}
        {team && project && group && <WorkflowPicker key={project.id + group.id} project={project} groupId={group.id}
            text={text} busy={busy || !!invalid} onChoose={workflow => onPlan(project, group, text, workflow)}
            onState={fields => onWorkflowState(project, group, fields)} />}
        <textarea ref={input} rows={2} aria-label={team ? '团队目标' : '消息内容'} readOnly={busy}
            placeholder={team ? '描述任务目标和验收要求，批准方案后才会派工' : '输入消息，Shift + Enter 换行'}
            value={value} onChange={event => change(team ? { ...draft, ...target, goal: event.target.value }
                : { ...draft, personal: event.target.value })}
            onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                }
            }} />
        <footer>
            {window.marianaDesktop && <>
                <input type="file" hidden ref={file} aria-label="本地文本文件" onChange={e => {
                    setPreview(e.target.files?.[0])
                    e.target.value = ''
                }}/>
                <button className="desktop-clip" type="button" title="预览本地文本文件，也可拖到输入框" aria-label="插入本地文本"
                    disabled={busy} onClick={() => file.current?.click()}><Paperclip size={16}/></button>
                {preview && <FilePreview file={preview} value={value} close={() => setPreview(undefined)}
                    insert={text => change(team ? { ...draft, ...target, goal: text } : { ...draft, personal: text })}/>}
            </>}
            <button className="composer-switch" type="button" role="switch" aria-label="团队模式"
                aria-checked={team} disabled={busy} onClick={() => change({ ...draft, ...target, team: !team })}>
                <span aria-hidden />团队模式
            </button>
            {tooLong ? <span role="alert">{team ? '团队目标' : '消息'}不能超过 8192 个 UTF-8 字节。</span>
                : <span>{team ? '仅发送当前目标，不共享私聊记录。批准后派工'
                    : unavailable ? unavailable
                    : nativeTeam ? engines[engine] + ' · 原生子 Agent × 2 · 发送前确认'
                    : subteamSize ? engines[engine] + (autonomous ? ' · 自主派工' : ' · 子团队 ' + subteamSize + ' 人') +
                        (engine === 'offline' ? ' · 本地演练' : acp ? ' · 发送前确认' : ' · 需要 ACP')
                    : engine === 'offline' ? '离线模拟 · 只回显消息'
                    : !acp ? '当前宿主未启用 ACP，暂时无法发送。' : engines[engine] + ' · 发送前确认'}</span>}
            {team ? <button className="btn primary composer-plan" type="submit" key="plan" disabled={!ready}>
                生成开工方案<ArrowUp size={16} /></button>
                : pending ? <button className="btn primary" type="button" key="stop" aria-label="停止生成" title="停止生成"
                    disabled={busy} onClick={onCancel}><Square size={13} fill="currentColor" /></button> :
                    <button className="btn primary" type="submit" key="send" aria-label="发送消息" title="发送消息"
                        disabled={!ready}><ArrowUp size={18} strokeWidth={2.3} /></button>}
        </footer>
    </form>
}
