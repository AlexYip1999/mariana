// Adapted from Rowboat's create-project-dialog and project-workbench (Apache-2.0).
// Uses local project identities and explicit engines instead of an Electron workspace.
import { useWindowDraft } from './drafts'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { engineLabel } from './Subteam'
import { engines, shortAgentId, memberScope, skillNames, type AgentProfile, type Group, type Project, type TeamEntry } from './model'

export type DialogKind = 'project' | 'group' | 'seat' | 'inbox'
export function Modal({ title, busy, close, children }: {
    title: string; busy: boolean; close: () => void; children: ReactNode
}) {
    const ref = useRef<HTMLDialogElement>(null)
    useEffect(() => {
        const dialog = ref.current!
        dialog.showModal()
        dialog.querySelector<HTMLElement>('input, select, .project-window-inbox-item')?.focus()
        return () => dialog.close()
    }, [])
    return <dialog className="workbench-dialog" ref={ref} aria-label={title}
        onCancel={event => { event.preventDefault(); if (!busy) close() }}>
        <header><h2>{title}</h2>
            <button type="button" aria-label="关闭" disabled={busy} onClick={close}><X size={17}/></button>
        </header>
        {children}
    </dialog>
}

type Props = {
    kind: DialogKind
    project?: Project
    group?: Group
    profiles: AgentProfile[]
    acp: boolean
    busy: boolean
    error: string
    close: () => void
    save: (action: string, data: Record<string, unknown>) => void
    inbox: TeamEntry[]
    openSession: (entry: TeamEntry) => void
}
function profileOptions(profiles: AgentProfile[]) {
    const names = new Map<string, number>()
    for (const profile of profiles) names.set(profile.name, (names.get(profile.name) ?? 0) + 1)
    return profiles.map(profile => {
        const source = profile.members[0]?.projectName ?? (profile.chats.length ? '单聊' : 'Agent 档案')
        const shortId = shortAgentId(profile.id)
        return <option key={profile.id} value={profile.id}>
            {profile.name}{names.get(profile.name)! > 1 && shortId && ' · ' + shortId} · {engines[profile.engine]} · {source}
        </option>
    })
}

export function WorkbenchDialog({ kind, project, group, profiles, acp, busy, error, close, save, inbox, openSession }: Props) {
    const [reuse, setReuse] = useState(false)
    const [agentId, setAgentId] = useState('')
    const [createAssistant, setCreateAssistant] = useState(false)
    const [engine, setEngine] = useState('offline')
    const formRef = useRef<HTMLFormElement>(null)
    const [edited, setEdited] = useState(false)
    function checkFields() {
        const fields = formRef.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
            'input:not([type=checkbox]), textarea')
        setEdited(!!fields && Array.from(fields).some(field => field.value !== field.defaultValue))
    }
    useLayoutEffect(checkFields, [createAssistant, reuse, agentId])
    const dirty = edited || createAssistant || (kind === 'seat' && reuse) || !!agentId || engine !== 'offline'
    useWindowDraft(dirty)
    const isGroup = kind === 'group'
    const isSeat = kind === 'seat'
    const noun = group?.parentId ? '子组' : '工作组'
    const title = { project: '新建项目', group: '新建' + noun, seat: '添加岗位', inbox: '待我处理' }[kind]
    const adding = isSeat || createAssistant
    const choosing = isGroup || (adding && reuse)
    // Existing seats keep their project-local role and member ID in other groups.
    // When creating a project the currently visible project's seats are all eligible.
    const local = new Map((isSeat || isGroup) && project
        ? project.members.map(member => [member.agentId ?? memberScope(project.id, member.id), member])
        : [])
    const available = profiles.filter(profile => !local.has(profile.id))
    const localSeats = [...local].filter(([, member]) => isGroup || !group?.memberIds.includes(member.id))
    const seat = localSeats.find(([id]) => id === agentId)?.[1]
    const profile = profiles.find(item => item.id === agentId)
    const selected = seat ?? available.find(item => item.id === agentId)
    const invalid = choosing && !selected && (!isGroup || !!agentId)
    return <Modal title={title} busy={busy} close={close}>
        {kind === 'inbox' ? <ul className="project-window-inbox-list">
            {inbox.map(({ project, task }) => {
                const group = project.groups.find(g => g.id === task.groupId)
                const origin = group?.parentId ? project.name + ' / ' + group.name : project.name
                return <li key={task.id}><button type="button" className="project-window-inbox-item" onClick={() => openSession({ project, task })}>
                    <span className="project-window-inbox-main"><span className="project-window-inbox-title">{task.text}</span>
                        <span className="project-window-inbox-origin" title={origin}>{origin} · {task.steps.length} 张工单</span>
                    </span><small>{task.stage === 'review' ? '待我验收' : '待我批准'}</small>
                </button></li>
            })}
            {!inbox.length && <li>暂无待办</li>}
        </ul> :
        <form ref={formRef} className="project-window-form" onInput={checkFields} onSubmit={event => {
            event.preventDefault()
            if (busy || invalid) return
            const form = new FormData(event.currentTarget)
            const name = String(form.get('memberName') ?? '').trim()
            const link = seat ? { memberId: seat.id } : { agentId, profileRevision: profile?.revision }
            const member = reuse ? { ...link, name: name || undefined } : {
                name, engine, instructions: form.get('instructions'), skills: skillNames(String(form.get('skills') ?? '')),
            }
            if (isSeat) save('add', member)
            else if (isGroup) save('group', { name: form.get('name'), parentId: group?.id, ...(selected && link), memberName: name || undefined })
            else save('create', { name: form.get('name'), assistant: createAssistant ? member : undefined })
        }}>
            {group && (isGroup || isSeat) && <small>{group.parentId ? '所属工作组' : '所属项目'} · {group.name}</small>}
            {!isSeat && <label>{isGroup ? noun : '项目'}名称<input maxLength={120} name="name" required autoComplete="off" /></label>}
            {kind === 'project' && <label className="project-workspace-share">
                <input type="checkbox" checked={createAssistant} onChange={e => setCreateAssistant(e.target.checked)} />同时设置项目助理
            </label>}
            {adding && <section className="project-agent-modes" aria-label="岗位来源">
                <button type="button" aria-pressed={!reuse} disabled={busy} onClick={() => setReuse(false)}>新建 Agent</button>
                <button type="button" aria-pressed={reuse} disabled={busy} onClick={() => setReuse(true)}>复用 Agent</button>
            </section>}
            {choosing && <>
                <label>{isGroup ? '组长' : '选择 Agent'}<select aria-label={isGroup ? '组长' : '选择 Agent'} disabled={busy} value={agentId}
                    onChange={e => setAgentId(e.target.value)}>
                    <option value="" disabled={!isGroup}>{isGroup ? '暂不设置' : '请选择 Agent'}</option>
                    {agentId && !selected && <option value={agentId} disabled>选择已失效，请重新选择</option>}
                    {localSeats.length > 0 && <optgroup label="本项目岗位">
                        {localSeats.map(([id, m]) => <option key={id} value={id}>{m.name} · {engines[m.engine]}</option>)}
                    </optgroup>}
                    {available.length > 0 && <optgroup label="可加入本项目">{profileOptions(available)}</optgroup>}
                </select></label>
                {!isGroup && !localSeats.length && !available.length && <small>暂无可复用的 Agent。可以在这里新建，也可以先创建单聊。</small>}
                {selected && <>
                    <section className="project-agent-summary" aria-label="Agent 档案">
                        <strong>{profile?.name ?? selected.name} · {engineLabel(selected)}</strong>
                        {!!profile?.subteam?.length && <small>直属子团队 · {profile.subteam.length} 人</small>}
                        {profile && <small>{profile.chats.length} 个单聊 · {profile.members.length} 个项目
                            {profile.members.length > 0 && ' · ' + profile.members.map(m => m.projectName).join('、')}</small>}
                        <small>能力 · {selected.skills?.join('、') || '未填写'}</small>
                        <p>职责 · {selected.instructions || '未填写'}</p>
                    </section>
                    {seat ? <small>将沿用本项目的「{seat.name}」岗位，加入新的工作组。</small> :
                        <label>岗位别名<input key={agentId} name="memberName" maxLength={120}
                            autoComplete="off" placeholder={'仅此项目，留空使用「' + selected.name + '」'} /></label>}
                    <small>{!seat && '岗位别名仅用于本项目。'}各处共用职责、能力、技能与记忆。单聊记录不会传给团队。
                        {selected.engine !== 'offline' && (acp ? '外部调用前会确认是否附带资料。' : '当前宿主未启用 ACP，暂时无法调用此引擎。')}
                    </small>
                </>}
            </>}
            {adding && <fieldset className="project-new-agent" hidden={reuse} disabled={busy || reuse}>
                <label>{createAssistant ? '助理名称' : '岗位名称'}<input required name={reuse ? undefined : 'memberName'} maxLength={120}
                    defaultValue={createAssistant ? '项目助理' : ''} placeholder="例如 技术制作人" /></label>
                <label>执行引擎<select value={engine} onChange={e => setEngine(e.target.value)}>
                    {Object.entries(engines).map(([id, name]) =>
                        <option value={id} key={id} disabled={id !== 'offline' && !acp}>{name}</option>)}
                </select></label>
                <label>岗位能力<input name="skills" placeholder="例如 编程、战斗回放、性能分析" /></label>
                <label>岗位职责<textarea name="instructions" maxLength={8192} placeholder="描述该岗位的分工与交付要求（可选）" /></label>
                <small>{engine === 'offline' ? '离线演练只模拟交接，不调用模型。' : '使用外部引擎拟单或执行前会单独确认。岗位能力可供助理选人，请勿填写敏感信息。'}</small>
            </fieldset>}
            {isSeat && !group?.memberIds.length && <small>第一个岗位将担任{group?.parentId ? '组长' : '项目助理'}，之后可更换。</small>}
            {error && <p role="alert">{error}</p>}
            <div><button className="btn ghost" type="button" disabled={busy} onClick={close}>取消</button>
                <button className="btn primary" disabled={busy || invalid}>{busy ? '保存中…' : isSeat ? '添加岗位' : isGroup ? '创建' + noun : '创建项目'}</button>
            </div>
        </form>}
    </Modal>
}
