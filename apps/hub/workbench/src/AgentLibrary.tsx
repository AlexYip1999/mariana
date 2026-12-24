import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Bot, Check, MessageSquare, Plus, Search, Trash2, X } from 'lucide-react'
import { engines, shortAgentId, skillNames, type AgentProfile, type Engine } from './model'
import { SubteamEditor, teamChoices } from './SubteamEditor'
import { useWindowDraft } from './drafts'
import { AgentResources } from './AgentResources'
import type { AgentDirectory } from './useAgents'
import './AgentLibrary.css'

const modelExample = {
    codex: 'gpt-6.1-terra[low]', 'claude-code': 'deepseek-flash[1m]', dsh: 'codemaker/deepseek-flash',
}

type Props = {
    directory: AgentDirectory
    supportsNativeTeam: boolean
    supportsSubteams: boolean
    supportsAutonomy: boolean
    initial?: string
    close: () => void
    onChat: (profile: AgentProfile) => void
    onConversation: (id: string) => void
    onProject: (path?: string) => void
    onChange: () => Promise<void>
}

type Edit = {
    name: string; engine: Engine; instructions: string; skills: string; revision?: string
    nativeTeam: boolean; model: string; subteam: string[]; autonomous: boolean
}
type Draft = { original: Edit; edit: Edit }
function draft(profile?: AgentProfile): Draft {
    const edit = {
        name: profile?.name ?? '', engine: profile?.engine ?? 'offline', instructions: profile?.instructions ?? '',
        model: profile?.model ?? '', subteam: profile?.subteam ?? [], autonomous: !!profile?.autonomous,
        skills: profile?.skills.join('、') ?? '', revision: profile?.revision, nativeTeam: !!profile?.nativeTeam,
    }
    return { original: edit, edit }
}

export function AgentLibrary({ directory, supportsNativeTeam, supportsSubteams, supportsAutonomy, initial, close, onChat, onConversation, onProject, onChange }: Props) {
    const { profiles, error, refresh } = directory
    const ref = useRef<HTMLDialogElement>(null)
    const [filter, setFilter] = useState('')
    const [scope, setScope] = useState('all')
    const [selected, setSelected] = useState(initial ?? profiles[0]?.id ?? '')
    const profile = profiles.find(p => p.id === selected)
    const [drafts, setDrafts] = useState(new Map<string, Draft>())
    const [{ original, edit }, setDraft] = useState(() => draft(profile))
    const [busy, setBusy] = useState(false)
    const [issue, setIssue] = useState('')
    const [notice, setNotice] = useState('')
    const missing = !!selected && !profile
    const stale = !!profile && edit.revision !== profile.revision
    const changed = JSON.stringify(edit) !== JSON.stringify(original) &&
        (!!profile || !!edit.name || !!edit.instructions || !!edit.skills || !!edit.model || !!edit.subteam.length || edit.nativeTeam)
    useWindowDraft(!!changed || drafts.size > 0)
    const onlyTeamChanged = stale && JSON.stringify({ ...original, revision: profile.revision }) === JSON.stringify(draft(profile).original)
    const nested = !!profile?.parents?.length
    const canDelegate = edit.engine !== 'offline' && supportsNativeTeam && !nested && !edit.subteam.length
    const { engine, subteam } = edit
    const team = useMemo(() => teamChoices(selected, { engine, subteam }, profiles), [selected, engine, subteam, profiles])
    const invalidModel = !!edit.model.trim() && !/^[a-z0-9][a-z0-9._:/+\[\]-]{0,127}$/i.test(edit.model.trim())
    const blocked = edit.nativeTeam && !canDelegate || !!team.issue || invalidModel ||
        (edit.autonomous && (!supportsAutonomy || !edit.subteam.length)) ||
        (!supportsSubteams && (!!edit.subteam.length || !!edit.model))
    const removable = profile?.shared && !nested && !profile.chats.length && !profile.members.length
    const query = filter.trim().toLowerCase()
    const visible = profiles.filter(item => scope === 'all' || (scope === 'team' && item.members.length) ||
        (scope === 'shared' && item.shared) || (scope === 'sub' && item.subteam?.length))
        .filter(item => [item.name, engines[item.engine], shortAgentId(item.id), ...item.skills,
        ...item.members.flatMap(m => [m.name, m.projectName])].some(name => name.toLowerCase().includes(query)))

    const filtered = !!profile && !visible.some(item => item.id === selected)
    // The chat can arrive before the directory. Initialize an empty editor
    // exactly once, without overwriting a draft on subsequent refreshes.
    useLayoutEffect(() => {
        if (profile && original.revision === undefined && !changed) setDraft(draft(profile))
    }, [profile, original.revision, changed])
    useEffect(() => {
        if (filtered) ref.current?.querySelector('form')?.scrollTo(0, 0)
    }, [filtered, selected])

    useEffect(() => {
        const dialog = ref.current!
        dialog.showModal()
        void refresh()
        return () => dialog.close()
    }, [refresh])

    // Keep drafts in memory while navigating between the parent and child
    // profiles. Closing the library never persists private role descriptions.
    function leave(next: () => void) {
        if (!busy && ((!changed && !drafts.size) || window.confirm('还有未保存的档案修改。离开并放弃这些修改？'))) next()
    }
    function select(item?: AgentProfile, saved = false) {
        const key = item?.id ?? ''
        const pending = new Map(drafts)
        if (changed && !saved) pending.set(selected, { original, edit })
        setSelected(key)
        setDraft(pending.get(key) ?? draft(item))
        pending.delete(key)
        setDrafts(pending)
        ref.current?.querySelector('form')?.scrollTo(0, 0)
        setNotice('')
        setIssue('')
    }
    function change(fields: Partial<Edit>) {
        setDraft({ original, edit: { ...edit, ...fields } })
        setIssue('')
        setNotice('')
    }
    async function save(remove = false) {
        if (busy || missing || filtered || stale || (!remove && blocked)) return
        if (remove && (!removable || !window.confirm('永久删除 Agent 档案「' + profile.name + '」？'))) return
        setBusy(true)
        setIssue('')
        setNotice('')
        try {
            const fields = { id: selected, ...edit, model: edit.model.trim(), skills: skillNames(edit.skills) }
            const result = await directory.write(remove ? 'remove' : profile ? 'configure' : 'create', fields)
            // Read back the normalized values, including the new revision.
            select(result, true)
            setFilter('')
            setScope('all')
            setNotice(remove ? '档案已删除' : '档案已保存')
            await onChange()
        } catch (cause) {
            setIssue(cause instanceof Error ? cause.message : '保存失败，请重试。')
            void refresh()
        } finally { setBusy(false) }
    }

    return <dialog className="agent-library" ref={ref} aria-label="Agent 库"
        onCancel={e => { e.preventDefault(); leave(close) }}>
        <header><Bot size={19}/><h2>Agent 库</h2><span>{profiles.length}</span>
            <button type="button" aria-label="新建 Agent" className="btn" disabled={busy} onClick={() => select()}><Plus size={15}/>新建 Agent{drafts.has('') && ' · 草稿'}</button>
            <button type="button" aria-label="关闭" disabled={busy} onClick={() => leave(close)}><X size={17}/></button>
        </header>
        <div className="library-content">
            <aside>
                <label><Search size={14}/><input type="search" placeholder="名称、项目或能力" aria-label="搜索 Agent"
                    value={filter} onChange={e => setFilter(e.target.value)} /></label>
                {window.marianaDesktop && <select className="desktop-agent-filter" aria-label="筛选 Agent 使用范围"
                    value={scope} onChange={e => setScope(e.target.value)}>
                    <option value="all">全部 Agent · {profiles.length}</option>
                    <option value="shared">共享档案</option>
                    <option value="team">已在项目中任职</option>
                    <option value="sub">带领子团队</option>
                </select>}
                <nav aria-label="Agent 列表">
                    {visible.map(item => <button key={item.id} type="button" aria-label={'选择 Agent ' + item.name}
                        aria-current={item.id === selected || undefined} disabled={busy} onClick={() => select(item)}>
                        <strong>{item.name}{item.nativeTeam && ' · 子 Agent × 2'}
                            {item.autonomous ? ' · 自主派工' : !!item.subteam?.length && ' · 直属 ' + item.subteam.length}
                            {drafts.has(item.id) && ' · 草稿'}</strong>
                        <span>{engines[item.engine]} · {item.chats.length} 个会话 · {item.members.length} 个项目</span>
                        <small>{item.members[0]?.projectName ?? (item.shared ? '共享档案' : '单聊')} · {shortAgentId(item.id)}</small>
                    </button>)}
                    {!visible.length && <p>{filter ? '没有匹配的 Agent' : '创建后可在会话和项目中复用。'}</p>}
                </nav>
            </aside>
            <form onSubmit={event => { event.preventDefault(); void save() }}>
                {filtered && <p className="library-filter-note" role="status">
                    当前筛选已隐藏「{profile.name}」，已暂停编辑。{changed && '草稿已保留。'}
                    <button type="button" className="btn" onClick={() => { setFilter(''); setScope('all') }}>显示当前档案</button>
                </p>}
                {error && <p role="alert">{error} <button type="button" onClick={() => void refresh()}>重试</button></p>}
                {missing ? <p role="alert">此 Agent 已不存在，请重新选择。</p> :
                    <fieldset disabled={busy || filtered} inert={filtered}>
                        <div className="library-fields">
                            <label>Agent 名称<input value={edit.name} placeholder="例如，质量工程师" autoComplete="off" required
                                onChange={e => change({ name: e.target.value })} /></label>
                            <label>执行引擎<select disabled={!!profile} value={edit.engine}
                                onChange={e => {
                                    const engine = e.target.value as Engine
                                    const clear = (engine === 'offline') !== (edit.engine === 'offline') && !!edit.subteam.length
                                    if (clear && !window.confirm('切换后需移除已选成员，继续切换？')) return
                                    change({ engine, nativeTeam: false, model: '', ...(clear && { subteam: [], autonomous: false }) })
                                }}>
                                {Object.entries(engines).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                            </select></label>
                        </div>
                        <label>模型 ID<input value={edit.model} disabled={edit.engine === 'offline' || !supportsSubteams}
                            placeholder={edit.engine === 'offline' ? '离线模拟不调用模型' : '留空使用默认模型，可填 ' + modelExample[edit.engine]}
                            aria-invalid={invalidModel || undefined} onChange={e => change({ model: e.target.value })} /></label>
                        {invalidModel && <p role="alert">请输入引擎支持的模型 ID，最多 128 个字符，不能包含空格。</p>}
                        <div className="library-delegation">
                            <label><input type="checkbox" aria-label="原生子 Agent 协作" aria-describedby="native-info"
                                checked={edit.nativeTeam} disabled={!canDelegate && !edit.nativeTeam}
                                onChange={e => change({ nativeTeam: e.target.checked })} />原生子 Agent 协作</label>
                            <p id="native-info">
                                {edit.engine === 'offline' ? '离线模拟不支持。请选择 Codex、Claude Code 或 DSH。'
                                    : nested || edit.subteam.length ? '自定义子团队中的成员不能同时使用原生协作。'
                                    : !supportsNativeTeam ? '当前宿主不支持原生协作。请启用 ACP 和原生协作支持。'
                                    : <>单聊和批准后的每张个人工单会委派两名子 Agent，拟单时不会调用。
                                        子 Agent 可接收同一引擎内获准的上下文，额外调用会增加费用。
                                        {edit.engine === 'codex' && 'Codex 会在本机保留 CLI 会话记录。'}
                                        {edit.engine === 'dsh' && 'DSH 会在本机保留会话和任务板记录。'}</>}
                            </p>
                        </div>
                        {supportsSubteams && !edit.nativeTeam && <SubteamEditor ids={edit.subteam} team={team}
                            autonomous={edit.autonomous} supportsAutonomy={supportsAutonomy}
                            setAutonomous={autonomous => change({ autonomous })}
                            update={subteam => change({ subteam, autonomous: !!subteam.length && edit.autonomous })} open={select} />}
                        {!supportsSubteams && <p>当前宿主不支持自定义子团队和模型选择。</p>}
                        <label>Agent 职责<textarea rows={3} value={edit.instructions} placeholder="描述工作范围和交付要求"
                            onChange={e => change({ instructions: e.target.value })} /></label>
                        <label>岗位能力<input value={edit.skills} placeholder="如测试设计、代码审查，用顿号分隔"
                            onChange={e => change({ skills: e.target.value })} /></label>
                        <div className="library-resources">
                            <p>助理和上级按能力标签派工。各处共用此 Agent 的技能与记忆，外发前需确认。</p>
                            {profile && <AgentResources scope={profile.id} disabled={busy} />}
                        </div>
                        {profile && <section>
                            <h3>使用范围</h3>
                            <p>{profile.chats.length} 个独立会话 · {profile.members.length} 个项目。私聊记录彼此隔离。</p>
                            {profile.parents?.map(parent => <button type="button" key={parent.id}
                                onClick={() => select(profiles.find(item => item.id === parent.id))}>
                                上级 · {parent.name}</button>)}
                            {profile.chats.map(chat => <button type="button" key={chat.id} title={'打开会话 · ' + chat.name}
                                onClick={() => leave(() => onConversation(chat.id))}><MessageSquare size={12}/>{chat.name}</button>)}
                            {profile.members.map(m => <button type="button" key={m.memberId}
                                onClick={() => leave(() => onProject(m.projectId))}>{m.projectName} / {m.name}</button>)}
                            <p>保存后各处使用同一份配置。会话名称和岗位别名保持不变。修改职责、派工方式或子团队后，待批工单可能需要重新拟单。</p>
                        </section>}
                        {stale && <p role="alert">当前档案或子团队已变动。
                            <button type="button" onClick={() => select(profile, true)}>重新加载</button>
                            {onlyTeamChanged && <button type="button" onClick={() =>
                                setDraft({ original: draft(profile).original, edit: { ...edit, revision: profile.revision } })}>
                                保留草稿并采用最新子团队</button>}
                        </p>}
                        {changed && !stale && <p>在库内切换档案会暂存草稿，保存后再发起单聊。</p>}
                        {issue && <p role="alert">{issue}</p>}
                        {notice && <p role="status">{notice}</p>}
                        <footer>
                            {removable && <button className="btn ghost" type="button" onClick={() => void save(true)}>
                                <Trash2 size={14}/>删除档案</button>}
                            {profile && <button className="btn" type="button" disabled={stale || !!changed} onClick={() => leave(() => onChat(profile))}>
                                <MessageSquare size={14}/>发起单聊</button>}
                            <button className="btn primary" disabled={stale || blocked || !edit.name.trim()} type="submit">
                                <Check size={14}/>{profile ? '保存档案' : '创建 Agent'}</button>
                        </footer>
                    </fieldset>}
            </form>
        </div>
    </dialog>
}
