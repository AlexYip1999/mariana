import { DraftRecovery } from './DraftRecovery'
import { Exercise } from './Exercise'
import { Mariana } from './Mariana'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
    ArrowRight, Bell, Check, ContactRound, ChevronDown, LoaderCircle, MessageSquare,
    PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRightOpen, Search, SlidersHorizontal, SquarePen, Trash2, X,
} from 'lucide-react'
import { engines, HubError, hubRequest, inProgress, needsAttention, type Capabilities, type Delegation, type Engine, type TeamEntry } from './model'
import { engineLabel, hasAutonomy, recipients, subteamNotice } from './Subteam'
import { delegationNotice } from './NativeDelegation'
import { AgentResources, chatScope, confirmResources } from './AgentResources'
import { blankDraft, Composer, teamTarget, type Draft } from './Composer'
import { Timeline, type Message } from './Timeline'
import { teamActions } from './TeamTurn'
import { TaskOverview } from './TaskOverview'
import { PaneHandle } from './PaneHandle'
import { setPreferences, usePreference } from './preferences'
import type { ProjectStore } from './useProjects'
import { useProgressList } from './useProgress'
import { submission } from './submission'
import { AgentLibrary } from './AgentLibrary'
import type { AgentDirectory } from './useAgents'
import { keepDraft, readDraft } from './drafts'
import './Chat.css'

const noTasks: TeamEntry[] = []
const filters = ['全部', '进行中', '待处理'] as const
type Thread = {
    requestId?: string
    agentRevision?: string; model?: string; delegation?: Delegation
    id: string; agentId?: string; name: string; engine: Engine; instructions: string; messages: Message[]; nativeTeam?: boolean
}
type ChatData = { chats: Thread[]; capabilities: Capabilities; chatId?: string }
export type ChatPreset = { agentId?: string; engine: Engine; name?: string; instructions?: string; seq: number }
type Props = {
    prepare: (path: string | undefined, source: string, pin: (projectId: string, groupId: string) => void) => void
    active: boolean
    launch?: ChatPreset
    route: string
    jump: number
    onTask: (path: string) => void
    onRoute: (path: string, replace?: boolean) => void
    onTeam: (path?: string) => void
    store: ProjectStore
    directory: AgentDirectory
}
type Action = 'create' | 'configure' | 'send' | 'cancel' | 'remove'
type Save = (action: Action, fields: Record<string, unknown>, unchanged?: () => boolean) => void

const running = (chat: Thread) => chat.messages.at(-1)?.status === 'running'
const bytes = (text: string) => new TextEncoder().encode(text.trim()).length
const problem = (error: unknown) => error instanceof Error ? error.message : '本地服务暂时不可用。'

function request(action: Action | 'list', fields?: Record<string, unknown>) {
    return hubRequest<ChatData>('chat.' + action, fields)
}

const uncertain = '未能确认提交结果。重试同一操作时会核对原记录，不会重复执行。'
type Attempt = Awaited<ReturnType<typeof submission>>
function accepted(data: ChatData, requestId: string) {
    return data.chats.find(c => c.requestId === requestId ||
        c.messages.some(m => m.role === 'user' && m.requestId === requestId))
}

type EditDraft = {
    name: string; instructions: string; draftEngine: Engine; reuse: boolean
    base?: { name: string; instructions: string; agentId?: string }
}
function configKey(chat?: Thread, preset?: ChatPreset) {
    return 'config/' + (chat?.id ?? 'new/' + JSON.stringify([preset?.agentId, preset?.name, preset?.engine, preset?.instructions]))
}
function Settings({ chat, preset, acp, busy, save, close, onTeam, directory, library }: {
    directory: AgentDirectory; library: (id?: string) => void
    chat?: Thread; preset?: ChatPreset; acp: boolean; busy: boolean; save: Save; close?: () => void; onTeam: () => void
}) {
    const key = configKey(chat, preset)
    const saved = readDraft<EditDraft>(key)
    const [draftEngine, setEngine] = useState(saved?.draftEngine ?? chat?.engine ?? preset?.engine ?? 'offline')
    const [name, setName] = useState(saved?.name ?? chat?.name ?? preset?.name ?? '')
    const [instructions, setInstructions] = useState(saved?.instructions ?? chat?.instructions ?? preset?.instructions ?? '')
    const [base, setBase] = useState(() => saved?.base ?? (chat && { name: chat.name, instructions: chat.instructions, agentId: chat.agentId }))
    const [reuse, setReuse] = useState(saved?.reuse ?? !!preset?.agentId)
    const edits = useRef(0)
    const scope = chat ? chat.agentId ?? chatScope(chat.id) : reuse ? preset?.agentId : undefined
    const profile = directory.profiles.find(item => item.id === scope)
    const linked = !!chat?.agentId || !!profile?.shared || reuse
    const engine = reuse ? profile?.engine ?? preset?.engine ?? draftEngine : draftEngine
    const hasSubteam = !!profile?.subteam?.length || !!chat?.delegation?.members.length
    const offlineHint = hasSubteam ? '子团队在本机模拟派工和反馈，不调用外部模型。' : '离线模拟只回显消息，适合演练对话流程。'
    const title = chat ? '对话配置' : '新建 Agent 对话'
    const invalid = bytes(name) > 256 ? '对话名称不能超过 256 个 UTF-8 字节。' :
        reuse && !profile ? '找不到原 Agent，请重新选择。' :
        !linked && bytes(instructions) > 4096 ? '岗位职责不能超过 4096 个 UTF-8 字节。' : ''
    const locked = busy || !!chat && running(chat)
    const collision = chat && base && (base.agentId !== chat.agentId ||
        (base.name !== chat.name && name.trim() !== base.name && name.trim() !== chat.name) ||
        (!linked && base.instructions !== chat.instructions && instructions.trim() !== base.instructions && instructions.trim() !== chat.instructions))
    const unsaved = name !== (base?.name ?? preset?.name ?? '') ||
        instructions !== (base?.instructions ?? preset?.instructions ?? '') ||
        (!chat && (draftEngine !== (preset?.engine ?? 'offline') || reuse !== !!preset?.agentId))
    useLayoutEffect(() => {
        keepDraft(key, unsaved ? { name, instructions, draftEngine, reuse, base } : undefined)
    }, [key, unsaved, name, instructions, draftEngine, reuse, base])
    return <div className="solo-settings" data-new={!chat || undefined}>
        <form aria-label={title} data-unsaved={unsaved} onReset={e => {
            e.preventDefault()
            keepDraft(key)
            setName(chat?.name ?? preset?.name ?? '')
            setInstructions(chat?.instructions ?? preset?.instructions ?? '')
            setEngine(chat?.engine ?? preset?.engine ?? 'offline')
            setReuse(!!preset?.agentId)
            setBase(chat && { name: chat.name, instructions: chat.instructions, agentId: chat.agentId })
        }} onChange={() => edits.current++} onSubmit={event => {
            event.preventDefault()
            if (locked || invalid || collision || !name.trim()) return
            const fields = { name: name.trim(), instructions: instructions.trim() }
            const form = event.currentTarget
            const revision = edits.current
            const unchanged = () => form.isConnected && revision === edits.current
            if (chat) save('configure', { id: chat.id, base, ...(linked ? { name: fields.name } : fields) })
            else if (reuse && profile) save('create', { name: fields.name, agentId: profile.id, profileRevision: profile.revision }, unchanged)
            else save('create', { ...fields, engine }, unchanged)
        }}>
            {chat ? <h2>{title}</h2> : <div className="solo-welcome">
                <Mariana/>
                <h2>{preset ? '新建 Agent 对话' : '开始一段新对话'}</h2>
                <span>先和一个 Agent 讨论，随时可以邀请团队协作。</span>
            </div>}
            {!chat && !linked && directory.profiles.length > 0 && <button type="button" className="solo-library-link"
                disabled={busy} onClick={() => library(scope)}><ContactRound size={15}/>从 Agent 库选择</button>}
            {preset?.agentId && <>
                <p>已带入岗位名称、引擎和职责。每个会话的消息独立保存。</p>
                <label className="solo-reuse"><input type="checkbox" checked={reuse} disabled={busy}
                    onChange={e => setReuse(e.target.checked)} />复用此 Agent 的配置、技能与记忆</label>
                {!reuse && <p>创建独立 Agent，仅复制名称、引擎和职责。</p>}
            </>}
            {linked && <div className="solo-profile">
                <span>关联 Agent · {profile?.name ?? chat?.name ?? preset?.name}
                    {(profile?.nativeTeam ?? chat?.nativeTeam) && ' · 原生子 Agent × 2'}
                    {!!profile?.model && ' · ' + profile.model}
                    {!!profile?.subteam?.length && ' · 直属成员 ' + profile.subteam.length}
                    {profile?.autonomous && ' · 自主派工'}</span>
                <button type="button" disabled={busy} onClick={() => library(scope)}>
                    {chat ? '管理档案' : '更换或管理 Agent'}<ArrowRight size={13}/>
                </button>
            </div>}
            <div className="solo-settings-row">
                <label>对话名称<input value={name} onChange={e => setName(e.target.value)}
                    placeholder="例如，代码审查助手" required disabled={locked} autoComplete="off" /></label>
                <label>执行引擎<span className="solo-select">
                    <select aria-label="执行引擎" value={engine} onChange={e => setEngine(e.target.value as Engine)} disabled={!!chat || reuse || busy}>
                        {Object.entries(engines).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select><ChevronDown size={15} />
                </span></label>
            </div>
            <label>岗位职责<textarea rows={4} placeholder="可选，描述这个 Agent 的职责和回答偏好。" value={linked ? profile?.instructions ?? instructions : instructions}
                disabled={locked || linked} onChange={e => setInstructions(e.target.value)} /></label>
            <p>{engine === 'offline' ? offlineHint : !acp
                ? '当前宿主未启用 ACP，可以保存配置，暂时无法发送消息。'
                : '请先在本机配置并授权引擎。每次发送前都需确认。'}
                {chat && ' 如需更换引擎，请新建对话。'}</p>
            {chat && <AgentResources scope={scope!} disabled={locked} />}
            {chat && base && collision && <div role="alert">
                其他窗口已修改了配置。当前草稿仍保留，请核对后选择。
                <p>最新名称　{chat.name}</p>
                {!linked && <p>最新职责　{chat.instructions || '未填写'}</p>}
                <button className="btn" type="button" disabled={locked} onClick={() => {
                    setName(chat.name)
                    setInstructions(chat.instructions)
                    setBase({ name: chat.name, instructions: chat.instructions, agentId: chat.agentId })
                }}>加载最新配置</button>
                {base.agentId === chat.agentId && <button className="btn" type="button" disabled={locked} onClick={() => {
                    if (name.trim() === base.name) setName(chat.name)
                    if (instructions.trim() === base.instructions) setInstructions(chat.instructions)
                    setBase({ name: chat.name, instructions: chat.instructions, agentId: chat.agentId })
                }}>保留我的修改</button>}
            </div>}
            {invalid && <p role="alert">{invalid}</p>}
            <footer>
                {chat && <button className="btn ghost" type="button" disabled={locked} onClick={() => {
                    if (window.confirm('删除对话「' + chat.name + '」及其全部单聊消息？此操作无法撤销。团队任务将继续保留和执行。' +
                        (linked ? '共享 Agent 档案及资料将保留。' : ''))) {
                        save('remove', { id: chat.id, keepTasks: true })
                    }
                }}><Trash2 size={14} />删除对话</button>}
                {close && <button className="btn" type="button" disabled={busy} onClick={() => { keepDraft(key); close() }}>取消</button>}
                <button className="btn primary" type="submit" disabled={locked || !!invalid || !!collision || !name.trim()}>
                    {chat ? <Check size={15} /> : <MessageSquare size={15} />}{chat ? '保存配置' : '创建对话'}
                </button>
            </footer>
            {!chat && !preset && <Exercise/>}
            {!chat && <button className="solo-team" type="button" onClick={onTeam}>管理项目<ArrowRight size={13}/></button>}
        </form>
    </div>
}

export function Chat({ active, prepare, launch, route, jump, onTask, onRoute, onTeam, store, directory }: Props) {
    const [library, setLibrary] = useState<string>()
    const [selected, focusTask] = route.split('/')
    const { state, mutate, loadError } = store
    const linked = useMemo(() => {
        const index = new Map<string, TeamEntry[]>()
        for (const project of state?.projects ?? []) {
            for (const task of project.tasks) {
                const id = task.conversationId
                if (!id) continue
                if (!index.has(id)) index.set(id, [])
                index.get(id)!.push({ project, task })
            }
        }
        return index
    }, [state])
    const [data, setData] = useState<ChatData>()
    const [editor, setEditor] = useState<'create' | 'configure'>()
    const [preset, setPreset] = useState<ChatPreset>()
    const [drafts, setDrafts] = useState<Record<string, Draft>>({})
    useLayoutEffect(() => {
        keepDraft('messages', Object.values(drafts).some(d => d.personal.trim() || d.goal.trim()) || undefined)
    }, [drafts])
    const unresolved = useRef(new Map<string, { attempt: Attempt; draft?: Draft; unchanged?: () => boolean }>())
    const [rail, setRail] = useState(false)
    const folded = usePreference('folded')
    const summary = usePreference('summary')
    const [query, setQuery] = useState('')
    const [filter, setFilter] = useState<typeof filters[number]>('全部')
    const search = useRef<HTMLInputElement>(null)
    const main = useRef<HTMLElement>(null)
    const [writing, setWriting] = useState(false)
    const busy = writing || store.busy
    const [error, setError] = useState('')
    const [readError, setReadError] = useState('')
    const chats = data?.chats ?? []
    const capabilities = data?.capabilities ?? state?.capabilities
    const supportsNativeTeam = !!capabilities?.acp && capabilities.nativeTeam === true
    const current = selected ? chats.find(chat => chat.id === selected) : chats[0]
    const missing = !!selected && !current && editor !== 'create'
    const chat = editor === 'create' ? undefined : current
    const tracking = chats.some(running)
    const { load, beginWrite, endWrite } = useProgressList<ChatData>('chat', active, tracking, setData, setReadError)
    const id = chat?.id ?? ''
    const draft = drafts[id] ?? blankDraft()
    const tasks = linked.get(id) ?? noTasks
    const attention = tasks.filter(needsAttention)
    const working = tasks.find(inProgress)
    const [expandedFor, expandComposer] = useState('')
    const decision = window.marianaDesktop && !editor && (focusTask
        ? attention.find(item => item.task.id === focusTask)
        : draft.team && !draft.goal ? attention[0] : undefined)
    const choice = decision ? decision.task : undefined
    const scope = decision ? decision.project.groups.find(g => g.id === choice?.groupId) : undefined
    const scopeName = decision && decision.project.name + ' / ' + (scope?.parentId ? scope.name : '整个项目')
    const token = choice && [choice.id, choice.stage, jump].join('/')
    const compact = !!choice && token !== expandedFor && !!chat && !running(chat)
    function inspectDecision() {
        if (!choice) return
        const turn = main.current?.querySelector<HTMLElement>('[data-task-id="' + CSS.escape(choice.id) + '"]')
        const collapsed = turn?.querySelector<HTMLButtonElement>('.team-origin button[aria-expanded=false]')
        const show = () => {
            const section = turn?.querySelector<HTMLElement>(choice.stage === 'review' ? '.auto-delivery' :
                choice.stage === 'clarification_required' ? '.auto-clarification' :
                choice.stage === 'waiting_human_review' ? '.auto-node-review' :
                choice.stage === 'contract_ready' ? '.auto-contract' : '.project-task-card[aria-label="开工方案"]')
            if (!section) return
            section.tabIndex = -1
            section.focus({ preventScroll: true })
            section.scrollIntoView({ block: section.offsetHeight > (turn?.parentElement?.clientHeight ?? 0) ? 'start' : 'center' })
        }
        if (collapsed) {
            collapsed.click()
            requestAnimationFrame(show)
        } else show()
    }
    const canInspect = !!chat && !editor && tasks.length > 0
    const profilesById = useMemo(() => new Map(directory.profiles.map(profile => [profile.id, profile])), [directory.profiles])
    const needle = query.trim().toLowerCase()
    const rows = chats.map(item => {
        const jobs = linked.get(item.id) ?? noTasks
        const profile = profilesById.get(item.agentId ?? chatScope(item.id))
        return { item, profile, waiting: jobs.filter(needsAttention).length, activeTeam: jobs.some(inProgress) }
    }).filter(({ item, profile, waiting, activeTeam }) => {
        if (filter === '进行中' && !activeTeam && !running(item)) return false
        if (filter === '待处理' && !waiting) return false
        return [item.name, engines[item.engine], profile?.name].some(text => text?.toLowerCase().includes(needle))
    })

    useEffect(() => {
        if (!active) return
        function find(event: KeyboardEvent) {
            if (event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey || document.querySelector('dialog[open]')) return
            if (event.altKey && !event.ctrlKey && !event.metaKey) {
                if (event.code === 'BracketLeft' && matchMedia('(min-width: 761px)').matches) {
                    event.preventDefault()
                    setPreferences({ folded: !folded })
                }
                if (event.code === 'BracketRight' && canInspect && matchMedia('(min-width: 1200px)').matches) {
                    event.preventDefault()
                    setPreferences({ summary: !summary })
                }
                return
            }
            if (!chats.length || event.altKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
            event.preventDefault()
            if (matchMedia('(max-width: 760px)').matches) setRail(true)
            else if (folded) setPreferences({ folded: false })
            requestAnimationFrame(() => { search.current?.focus(); search.current?.select() })
        }
        window.addEventListener('keydown', find)
        return () => window.removeEventListener('keydown', find)
    }, [active, chats.length, folded, canInspect, summary])

    function showNextTask() {
        const index = attention.findIndex(({ task }) => task.id === focusTask)
        onTask(id + '/' + attention[(index + 1) % attention.length].task.id)
    }

    // Pin the initial selection in the URL. Reordering the list in another
    // window must never change which conversation receives a message.
    useLayoutEffect(() => {
        if (active && !selected && current && !editor) onRoute(current.id, true)
    }, [active, selected, current, editor, onRoute])

    useEffect(() => {
        if (active && current && !editor) window.marianaDesktop?.remember(current.id)
    }, [active, current?.id, editor])
    const quote = useCallback((target: 'personal' | 'goal', text: string) => {
        if (token) expandComposer(token)
        setDrafts(prev => {
            const value = prev[id] ?? blankDraft()
            const next = value[target] ? value[target] + '\n' + text : text
            const destination = target === 'goal' ? teamTarget(state?.projects ?? [], value).target : {}
            return { ...prev, [id]: { ...value, ...destination, team: target === 'goal', [target]: next } }
        })
    }, [id, state, token])

    const teamSave = useCallback(async (action: string, fields: Record<string, unknown>, recipients?: string[]) => {
        setError('')
        const before = location.hash
        try {
            const result = await mutate(action, { ...fields, conversationId: id }, recipients)
            // Keep the new decision visible even when the conversation was in personal mode.
            if (result?.taskId && result.taskId !== fields.taskId && before === location.hash) {
                if (window.marianaDesktop && ['review','revise','rework_partial','rollback','continue'].includes(action)) onRoute(id + '/' + result.taskId, true)
                else if (focusTask) onRoute(id, true)
            }
            if (result && action === 'auto') setDrafts(prev => ({
                ...prev, [id]: { ...prev[id], goal: '', projectId: String(fields.projectId), groupId: String(fields.groupId) },
            }))
        } catch (e) {
            if (before === location.hash) setError(problem(e))
        }
    }, [id, mutate, focusTask, onRoute])

    function open(mode?: 'create' | 'configure', initial?: ChatPreset) {
        setError('')
        setRail(false)
        setPreset(initial)
        setEditor(mode)
    }
    useEffect(() => {
        setError('')
        setRail(false)
        setEditor(undefined)
        setPreset(undefined)
    }, [route, jump])
    useEffect(() => { if (!active) setLibrary(undefined) }, [active])
    useEffect(() => {
        if (launch) open('create', launch)
    }, [launch])

    // A committed turn can arrive via desktop sync after the response and
    // immediate lookup both failed. Never clear text edited in the meantime.
    useEffect(() => {
        if (!data) return
        for (const [key, pending] of unresolved.current) {
            const owner = accepted(data, key)
            if (!owner) continue
            unresolved.current.delete(key)
            pending.attempt.acknowledge()
            const submittedDraft = pending.draft
            if (submittedDraft) {
                setDrafts(prev => prev[owner.id] === submittedDraft
                    ? { ...prev, [owner.id]: { ...submittedDraft, personal: '' } } : prev)
            } else if (active && pending.unchanged?.()) {
                keepDraft(configKey(undefined, preset))
                setEditor(undefined)
                setPreset(undefined)
                onRoute(owner.id)
                void directory.refresh()
                if (owner.agentId) void store.load()
            }
            if (!unresolved.current.size) setError(current => current === uncertain ? '' : current)
        }
    }, [data, active, onRoute, directory.refresh, store.load])

    async function save(action: Action, fields: Record<string, unknown>, unchanged?: () => boolean) {
        if (!beginWrite()) return
        setWriting(true)
        setError('')
        const before = location.hash
        let attempt: Attempt | undefined
        let refresh = false
        try {
            if (action === 'send' && fields.confirm === true) {
                if (!chat || chat.id !== fields.id) return
                const scopes = recipients(chat, chat.agentId ?? chatScope(chat.id))
                fields = { ...fields, ...await confirmResources(scopes, fields.confirmAutonomous === true) }
            }
            if (action === 'send' || action === 'create') {
                attempt = await submission('chat', action === 'send' ? [action, fields.id, fields.text] :
                    [action, fields.name, fields.agentId, fields.engine, fields.instructions])
                fields = { ...fields, requestId: attempt.requestId }
            }
            if (before !== location.hash) return
            let result: ChatData
            try {
                result = await request(action, fields)
            } catch (cause) {
                if (!attempt || (cause instanceof HubError && cause.status < 500)) {
                    if (cause instanceof HubError && cause.status === 409) {
                        refresh = true
                        attempt?.acknowledge()
                    }
                    throw cause
                }
                // Read only. Recovery must never trigger a second paid request.
                const latest = await request('list').catch(() => undefined)
                const owner = latest && accepted(latest, attempt.requestId)
                if (!latest || !owner) {
                    unresolved.current.set(attempt.requestId, { attempt, draft: action === 'send' ? draft : undefined, unchanged })
                    refresh = true
                    throw new Error(uncertain)
                }
                result = { ...latest, chatId: owner.id }
            }
            if (attempt) {
                unresolved.current.delete(attempt.requestId)
                attempt.acknowledge()
            }
            if (action === 'create' || action === 'configure') keepDraft(configKey(chat, preset))
            setData(result)
            setReadError('')
            if (action === 'send') setDrafts(prev => {
                const next = { ...prev }
                const key = String(fields.id)
                if (next[key] === draft) next[key] = { ...next[key], personal: '' }
                return next
            })
            if (action === 'send' && focusTask && before === location.hash) onRoute(id, true)
            if (action === 'remove' || (action === 'create' && fields.agentId)) void store.load()
            if (action === 'create' || action === 'remove' || action === 'configure') await directory.refresh()
            if (before === location.hash && action !== 'send' && action !== 'cancel') {
                open()
                onRoute(result.chatId ?? result.chats[0]?.id ?? '')
            }
        } catch (e) {
            if (before === location.hash) setError(problem(e))
        } finally {
            endWrite(refresh)
            setWriting(false)
        }
    }

    return <div className="solo-chat" data-open={rail || undefined} data-folded={folded || undefined}
        onKeyDown={e => { if (e.key === 'Escape') setRail(false) }}>
        {rail && <div className="solo-scrim" onClick={() => setRail(false)} />}
        {!folded && <PaneHandle pane="chat"/>}
        <aside className="solo-rail" aria-label="对话侧栏">
            <header>{window.marianaDesktop ? '会话记录' : <>Mariana <span>Hub</span></>}
                <button className="solo-mobile" aria-label="关闭对话侧栏" onClick={() => setRail(false)}><X size={16}/></button>
            </header>
            <div className="solo-tools">
                <button className="solo-create" disabled={busy || !data} onClick={() => {
                    open('create')
                    requestAnimationFrame(() => main.current?.querySelector<HTMLInputElement>('.solo-settings-row input')?.focus())
                }}>
                    <SquarePen size={16}/>新建对话
                </button>
                <button className="solo-catalog" aria-label="Agent 库" type="button" disabled={busy} onClick={() => setLibrary('')}>
                    <ContactRound size={16}/>Agent 库
                </button>
            </div>
            {chats.length > 0 && <>
                <label className="solo-search">
                    <Search size={16}/>
                    <input type="search" ref={search} aria-label="搜索会话" placeholder="搜索会话" value={query}
                        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
                            if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery('') }
                        }}/>
                    {!query && <kbd>Ctrl K</kbd>}
                </label>
                <div className="solo-filters" role="group" aria-label="会话状态">
                    {filters.map(label => <button key={label} aria-pressed={filter === label}
                        onClick={() => setFilter(label)}>{label}</button>)}
                </div>
            </>}
            <nav aria-label="对话列表">
                {rows.map(({ item, waiting, activeTeam, profile }) => {
                    const value = drafts[item.id]
                    return <button key={item.id} disabled={busy} aria-current={item === chat || undefined}
                        aria-label={'打开对话 ' + item.name} onClick={() => { open(); onRoute(item.id) }}>
                        <b className="solo-avatar" data-kind={item.engine} aria-hidden>{Array.from(item.name)[0]}</b>
                        <span><strong>{item.name}</strong><small title={profile?.name}>{engines[item.engine]}{item.nativeTeam && ' · 子 Agent × 2'}
                            {hasAutonomy(item) ? ' · 自主派工' : item.delegation && ' · 子团队 ' + item.delegation.members.length + ' 人'}
                            {profile && profile.name !== item.name && ' · ' + profile.name}{activeTeam && ' · 团队执行中'}</small></span>
                        {waiting > 0 ? <small className="waiting">待处理 {waiting}</small> :
                            running(item) || activeTeam ? <LoaderCircle size={14} aria-label={activeTeam ? '团队执行中' : '正在回复'} /> :
                            (value?.personal || value?.goal) && <small>草稿</small>}
                    </button>
                })}
                {data && !chats.length && <p className="solo-empty"><MessageSquare size={23}/>新建的对话会出现在这里</p>}
                {chats.length > 0 && !rows.length && <div className="solo-empty">没有符合条件的会话
                    <button onClick={() => { setQuery(''); setFilter('全部') }}>清除筛选</button>
                </div>}
            </nav>
        </aside>
        <main ref={main} className="solo-main">
            <header className="solo-header">
                <button className="solo-mobile" aria-label="打开对话侧栏" aria-expanded={rail} onClick={() => setRail(true)}>
                    <PanelLeft size={17}/>
                </button>
                <button className="solo-fold" title={folded ? '展开会话列表' : '收起会话列表'}
                    aria-expanded={!folded} onClick={() => setPreferences({ folded: !folded })}>
                    {folded ? <PanelLeftOpen size={18}/> : <PanelLeftClose size={18}/>}
                </button>
                <h1>{chat?.name ?? '会话'}</h1>
                {chat && <>
                    <small title={engineLabel(chat)}>{engineLabel(chat)}</small>
                    {!editor && attention.length > 0 && (!choice || attention.length > 1) && <button className="solo-attention" onClick={showNextTask}
                        disabled={busy} title="定位下一项待批准或待验收的任务">
                        <Bell size={14} />待处理 {attention.length}
                    </button>}
                    {!editor && !attention.length && working && <button disabled={busy} className="solo-running"
                        onClick={() => onTask(id + '/' + working.task.id)}><LoaderCircle size={14}/>团队执行中</button>}
                    <button disabled={busy || running(chat)} onClick={() => open(editor ? undefined : 'configure')}
                        title="对话配置" aria-label="对话配置" aria-pressed={editor === 'configure'}>
                        <SlidersHorizontal size={16} /><span>对话配置</span>
                    </button>
                    {canInspect && !summary && <button className="overview-toggle" title="展开协作概览"
                        aria-label="展开协作概览" onClick={() => setPreferences({ summary: true })}><PanelRightOpen size={17}/></button>}
                </>}
            </header>
            {data && active && <DraftRecovery chats={chats} drafts={drafts} target={!editor && !busy ? chat : undefined}
                resolve={(from, part, destination) => {
                    setDrafts(previous => {
                        const source = previous[from]
                        if (!source?.[part] || (destination && previous[destination]?.[part])) return previous
                        const next = { ...previous, [from]: { ...source, [part]: '' } }
                        if (destination) {
                            const target = previous[destination] ?? blankDraft()
                            next[destination] = part === 'personal'
                                ? { ...target, team: false, personal: source.personal }
                                : { ...target, team: true, goal: source.goal, projectId: source.projectId, groupId: source.groupId }
                        }
                        return next
                    })
                    if (destination && token) expandComposer(token)
                }}/>}
            {readError && <div className="solo-error" role="alert">{readError}<button onClick={() => void load()}>重试</button></div>}
            {loadError && <div className="solo-error" role="alert">团队任务加载失败，{loadError}
                <button onClick={() => void store.load()}>重试</button></div>}
            {error && <div className="solo-error" role="alert">{error}<button onClick={() => setError('')}>关闭</button></div>}
            {!data ? (!readError && <p className="solo-wait" role="status">正在读取对话…</p>) :
                missing ? <div className="solo-greeting">
                    <MessageSquare size={26}/><h2>此会话已删除或不存在</h2>
                    <p>请从会话记录中选择其他对话，或创建新对话。</p>
                    <button className="btn" onClick={() => open('create')}>创建新对话</button>
                </div> : !chat || editor ? <Settings key={configKey(chat, preset)} preset={preset}
                    directory={directory} library={key => setLibrary(key ?? '')}
                    chat={chat} acp={data.capabilities.acp} save={save} busy={busy} onTeam={() => onTeam()}
                    close={current ? () => open() : undefined} /> :
                    <>
                        <Timeline key={id} name={chat.name} instructions={chat.instructions} messages={chat.messages}
                            nativeModels={data.capabilities.nativeModels} tasks={tasks} busy={busy} save={teamSave} quote={quote} active={active} focusTask={focusTask} jump={jump} onTeam={onTeam} />
                        {choice && <div className="decision-dock">
                            <span title={scopeName + ' · ' + choice.text}>{choice.feedback || choice.text}
                                <small>{choice.parentId ? '修订版' : '初版'} · {choice.id.slice(-6)} · {choice.steps.length} 张工单 · {scopeName}</small>
                            </span>
                            <button className="btn primary" onClick={inspectDecision}>
                                {choice.stage === 'review' ? '查看交付并验收' :
                                    choice.stage === 'clarification_required' ? '补充说明' :
                                    choice.stage === 'waiting_human_review' ? '审阅节点交付' :
                                    choice.stage === 'verification_error' ? '查看验收异常' :
                                    choice.stage === 'contract_ready' ? '查看公共契约' : '核对开工方案'}
                            </button>
                            <button className="btn" aria-expanded={!compact} onClick={() => expandComposer(compact ? token! : '')}>
                                {!compact ? '收起输入' : draft.personal || draft.goal ? '继续草稿' : '写消息'}
                            </button>
                        </div>}
                        {!compact && <Composer key={'input-' + id} draft={draft} change={value => setDrafts(prev => ({ ...prev, [id]: value }))}
                            projects={state?.projects ?? []} engine={chat.engine} busy={busy} pending={running(chat)}
                            autonomous={hasAutonomy(chat)} supportsAutonomy={data.capabilities.autonomous}
                            subteamSize={chat.delegation?.members.length} nativeTeam={chat.nativeTeam} supportsNativeTeam={supportsNativeTeam}
                            acp={data.capabilities.acp} onCancel={() => void save('cancel', { id, replyId: chat.messages.at(-1)?.id })}
                            onManage={path => {
                                const pin = (projectId: string, groupId: string) => setDrafts(previous => {
                                    const value = previous[id] ?? blankDraft()
                                    if (value.projectId === projectId && value.groupId === groupId) return previous
                                    return { ...previous, [id]: { ...value, team: true, projectId, groupId } }
                                })
                                // No default scope while a new target is being configured.
                                if (!path) pin('unselected', '')
                                prepare(path, id, pin)
                            }}
                            onPlan={(project, group, text) => teamActions(project, group, undefined, teamSave).onAuto(text)}
                            onSend={text => {
                                const external = chat.engine !== 'offline'
                                const native = !!chat.nativeTeam
                                if (native && (!external || !supportsNativeTeam)) return
                                if (external && !window.confirm('将向 ' + engines[chat.engine] +
                                    ' 发送对话名称、岗位职责、本次消息和本对话最近最多 8 轮成功问答，可能产生模型费用。' +
                                    (native ? delegationNotice([chat], data.capabilities.nativeModels, true)
                                        : subteamNotice([chat], true)) + '确认发送？')) return
                                void save('send', { id, text, confirm: external, agentRevision: chat.agentRevision,
                                    ...(native && { confirmNativeTeam: true }),
                                    ...(external && chat.delegation && { confirmDelegation: true }),
                                    ...(external && hasAutonomy(chat) && { confirmAutonomous: true }) })
                            }} />}
                    </>}
        </main>
        {canInspect && summary && <>
            <PaneHandle pane="overview"/>
            <TaskOverview entries={tasks} focus={focusTask} busy={busy}
                close={() => setPreferences({ summary: false })} locate={taskId => onTask(id + '/' + taskId)}/>
        </>}
        {active && library !== undefined && <AgentLibrary directory={directory} supportsNativeTeam={supportsNativeTeam}
            supportsSubteams={capabilities?.subteams === true} supportsAutonomy={capabilities?.autonomous === true}
            initial={library || chat?.agentId || (chat && chatScope(chat.id))} close={() => setLibrary(undefined)}
            onChange={async () => { await Promise.all([load(), store.load()]) }}
            onConversation={path => { setLibrary(undefined); open(); onRoute(path) }}
            onProject={path => { setLibrary(undefined); setRail(false); onTeam(path) }}
            onChat={profile => {
                setLibrary(undefined)
                open('create', { engine: profile.engine, agentId: profile.id, name: profile.name,
                    instructions: profile.instructions, seq: (preset?.seq ?? 0) + 1 })
            }}/>}
    </div>
}
