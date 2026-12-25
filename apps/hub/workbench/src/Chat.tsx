import { DraftRecovery } from './DraftRecovery'
import { Exercise } from './Exercise'
import { Mariana } from './Mariana'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
    ArrowRight, Bell, ContactRound, LoaderCircle, MessageSquare,
    PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRightOpen, Search, SlidersHorizontal, SquarePen, X,
} from 'lucide-react'
import { engines, HubError, hubRequest, inProgress, needsAttention, type Capabilities, type Delegation, type Engine, type TeamEntry } from './model'
import { engineLabel, hasAutonomy, recipients, subteamNotice } from './Subteam'
import { delegationNotice } from './NativeDelegation'
import { chatScope, confirmResources } from './AgentResources'
import { ChatSettings, SetupOptions, defaults, setupError, type Setup } from './ChatSettings'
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
import { keepDraft, useWindowDraft } from './drafts'
import './Chat.css'

const noTasks: TeamEntry[] = []
const filters = ['全部', '进行中', '待处理'] as const
type Thread = {
    requestId?: string
    agentRevision?: string; model?: string; delegation?: Delegation
    id: string; agentId?: string; name: string; title?: string; titleSource?: 'auto' | 'manual'
    engine: Engine; instructions: string; messages: Message[]; nativeTeam?: boolean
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
type Action = 'configure' | 'send' | 'start' | 'cancel' | 'remove'

const running = (chat: Thread) => chat.messages.at(-1)?.status === 'running'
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
    const [editor, setEditor] = useState(false)
    const [setup, setSetup] = useState<Setup>(defaults)
    useWindowDraft(!setup.reuse && !!(setup.name.trim() || setup.instructions.trim()))
    const [drafts, setDrafts] = useState<Record<string, Draft>>({})
    useLayoutEffect(() => {
        keepDraft('messages', Object.values(drafts).some(d => d.personal.trim() || d.goal.trim()) || undefined)
    }, [drafts])
    const unresolved = useRef(new Map<string, { attempt: Attempt; draft: Draft; setup?: Setup }>())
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
    const chat = selected ? chats.find(chat => chat.id === selected) : chats[0]
    const missing = !!selected && selected !== 'new' && !chat
    const previous = useRef('')
    const tracking = chats.some(running)
    const { load, beginWrite, endWrite } = useProgressList<ChatData>('chat', active, tracking, setData, setReadError)
    const id = chat?.id ?? 'new'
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
    const profile = setup.reuse && setup.agentId ? profilesById.get(setup.agentId) : undefined
    const target: Pick<Thread, 'name' | 'engine' | 'delegation' | 'nativeTeam' | 'model'> = chat ?? profile ?? setup
    const first = profile ? { agentId: profile.id, profileRevision: profile.revision } :
        { engine: setup.engine, name: setup.name.trim() || '助手', instructions: setup.instructions.trim() }
    const invalid = !chat && !!setupError(setup, profile)
    const needle = query.trim().toLowerCase()
    const rows = chats.map(item => {
        const jobs = linked.get(item.id) ?? noTasks
        const profile = profilesById.get(item.agentId ?? chatScope(item.id))
        return { item, profile, waiting: jobs.filter(needsAttention).length, activeTeam: jobs.some(inProgress) }
    }).filter(({ item, profile, waiting, activeTeam }) => {
        if (filter === '进行中' && !activeTeam && !running(item)) return false
        if (filter === '待处理' && !waiting) return false
        return [item.title ?? item.name, item.name, engines[item.engine], profile?.name].some(text => text?.toLowerCase().includes(needle))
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
        if (active && !selected && chat && !editor) onRoute(chat.id, true)
        if (chat) previous.current = route || chat.id
    }, [active, selected, chat, editor, onRoute, route])

    useEffect(() => {
        if (active && chat && !editor) window.marianaDesktop?.remember(chat.id)
    }, [active, chat?.id, editor])
    const quote = useCallback((target: 'personal' | 'goal', text: string) => {
        if (token) expandComposer(token)
        setDrafts(prev => {
            const value = prev[id] ?? blankDraft()
            const next = value[target] ? value[target] + '\n' + text : text
            const destination = target === 'goal' ? teamTarget(state?.projects ?? [], value).target : {}
            return { ...prev, [id]: { ...value, ...destination, team: target === 'goal', [target]: next } }
        })
    }, [id, state, token])

    function adopt(owner: string, submitted: Draft, part: 'personal' | 'goal', config: Setup) {
        setDrafts(prev => {
            if (prev.new !== submitted) return prev
            const { new: source, ...rest } = prev
            return { ...rest, [owner]: { ...source, [part]: '' } }
        })
        if (drafts.new === submitted) setSetup(value => value === config ? defaults : value)
        void directory.refresh()
    }

    async function teamSave(action: string, fields: Record<string, unknown>, recipients?: string[]) {
        if (action === 'workflow_state') {
            setError('')
            try { await mutate(action, fields) }
            catch (e) { setError(problem(e)) }
            return
        }
        if (!chat && (invalid || action !== 'auto' || !beginWrite())) return
        setError('')
        const before = location.hash
        if (!chat) setWriting(true)
        try {
            const result = await mutate(action, { ...fields, ...(chat ? { conversationId: id } : { conversationDraft: first }) }, recipients)
            if (!chat && result?.conversationId) {
                adopt(result.conversationId, draft, 'goal', setup)
                // A background poll may still describe the list before this plan.
                // The plan is already accepted, so only retry reading the chats.
                try {
                    setData(await request('list'))
                    setReadError('')
                } catch (cause) {
                    setReadError(problem(cause))
                }
                if (before === location.hash) onRoute(result.conversationId, true)
                return
            }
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
        } finally {
            if (!chat) {
                endWrite()
                setWriting(false)
            }
        }
    }

    function open(configure = false) {
        setError('')
        setRail(false)
        setEditor(configure)
    }
    function start(initial?: Omit<ChatPreset, 'seq'>) {
        open()
        if (initial) {
            setSetup({ name: initial.name ?? '', instructions: initial.instructions ?? '',
                engine: initial.engine, agentId: initial.agentId, reuse: !!initial.agentId })
            setDrafts(prev => prev.new?.team ? { ...prev, new: { ...prev.new, team: false } } : prev)
        }
        if (route !== 'new') onRoute('new')
        requestAnimationFrame(() => main.current?.querySelector<HTMLTextAreaElement>('.solo-prompt textarea')?.focus())
    }
    useLayoutEffect(() => { open() }, [route, jump])
    useEffect(() => { if (!active) setLibrary(undefined) }, [active])
    useLayoutEffect(() => { if (launch) start(launch) }, [launch])
    useLayoutEffect(() => {
        if (active && data && !missing && !chat && !library && !document.querySelector('dialog[open]')) {
            main.current?.querySelector<HTMLTextAreaElement>('.solo-prompt textarea')?.focus()
        }
    }, [active, !!data, missing, id, library])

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
            if (pending.setup) {
                if (active && id === 'new' && drafts.new === submittedDraft && setup === pending.setup) onRoute(owner.id, true)
                adopt(owner.id, submittedDraft, 'personal', pending.setup)
                if (owner.agentId) void store.load()
            } else {
                setDrafts(prev => prev[owner.id] === submittedDraft
                    ? { ...prev, [owner.id]: { ...submittedDraft, personal: '' } } : prev)
            }
            if (!unresolved.current.size) setError(current => current === uncertain ? '' : current)
        }
    }, [data, active, onRoute, directory.refresh, store.load])

    async function save(action: Action, fields: Record<string, unknown>) {
        if (!beginWrite()) return
        setWriting(true)
        setError('')
        const before = location.hash
        let attempt: Attempt | undefined
        let refresh = false
        try {
            if ((action === 'send' || action === 'start') && fields.confirm === true) {
                const scope = chat ? chat.agentId ?? chatScope(chat.id) : profile?.id
                if (scope) fields = { ...fields, ...await confirmResources(recipients(target, scope), fields.confirmAutonomous === true) }
            }
            if (action === 'send' || action === 'start') {
                attempt = await submission('chat', action === 'send' ? [action, fields.id, fields.text] :
                    [action, fields.text, fields.name, fields.agentId, fields.engine, fields.instructions])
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
                    unresolved.current.set(attempt.requestId, { attempt, draft, setup: action === 'start' ? setup : undefined })
                    refresh = true
                    throw new Error(uncertain)
                }
                result = { ...latest, chatId: owner.id }
            }
            if (attempt) {
                unresolved.current.delete(attempt.requestId)
                attempt.acknowledge()
            }
            if (action === 'configure' || action === 'remove') keepDraft('config/' + id)
            if (action === 'start' && result.chatId) adopt(result.chatId, draft, 'personal', setup)
            setData(result)
            setReadError('')
            if (action === 'send') setDrafts(prev => {
                const next = { ...prev }
                const key = String(fields.id)
                if (next[key] === draft) next[key] = { ...next[key], personal: '' }
                return next
            })
            if (action === 'send' && focusTask && before === location.hash) onRoute(id, true)
            if (action === 'remove' || (action === 'start' && fields.agentId)) void store.load()
            if (action === 'remove' || action === 'configure') await directory.refresh()
            if (before === location.hash && action !== 'send' && action !== 'cancel') {
                open()
                onRoute(result.chatId ?? result.chats[0]?.id ?? '', action === 'start')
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
                <button className="solo-create" aria-label="新建对话" disabled={busy || !data} onClick={() => start()}>
                    <SquarePen size={16}/>新建对话{chat && (drafts.new?.personal || drafts.new?.goal) && <small>草稿</small>}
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
                        aria-label={'打开对话 ' + (item.title ?? item.name)} onClick={() => { open(); onRoute(item.id) }}>
                        <b className="solo-avatar" data-kind={item.engine} aria-hidden>{Array.from(item.name)[0]}</b>
                        <span><strong>{item.title ?? item.name}</strong><small title={profile?.name}>{item.name} · {engines[item.engine]}{item.nativeTeam && ' · 子 Agent × 2'}
                            {hasAutonomy(item) ? ' · 自主派工' : item.delegation && ' · 子团队 ' + item.delegation.members.length + ' 人'}
                            {activeTeam && ' · 团队执行中'}</small></span>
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
                <h1>{chat?.title ?? chat?.name ?? (missing ? '会话' : '新对话')}</h1>
                {!chat && !missing && <button className="start-reset" type="button" disabled={busy} onClick={() => {
                    setDrafts(prev => ({ ...prev, new: blankDraft() }))
                    setSetup(defaults)
                    open()
                    const back = previous.current
                    if (chats.length) onRoute(chats.some(c => c.id === back.split('/')[0]) ? back : chats[0].id, true)
                }}>取消</button>}
                {chat && <>
                    <small title={engineLabel(chat)}>{engineLabel(chat)}</small>
                    {!editor && attention.length > 0 && (!choice || attention.length > 1) && <button className="solo-attention" onClick={showNextTask}
                        disabled={busy} title="定位下一项待批准或待验收的任务">
                        <Bell size={14} />待处理 {attention.length}
                    </button>}
                    {!editor && !attention.length && working && <button disabled={busy} className="solo-running"
                        onClick={() => onTask(id + '/' + working.task.id)}><LoaderCircle size={14}/>团队执行中</button>}
                    <button disabled={busy || running(chat)} onClick={() => open(!editor)}
                        title="对话配置" aria-label="对话配置" aria-pressed={editor}>
                        <SlidersHorizontal size={16} /><span>对话配置</span>
                    </button>
                    {canInspect && !summary && <button className="overview-toggle" title="展开协作概览"
                        aria-label="展开协作概览" onClick={() => setPreferences({ summary: true })}><PanelRightOpen size={17}/></button>}
                </>}
            </header>
            {data && active && <DraftRecovery chats={chats} drafts={drafts} target={!editor && !busy && !missing ?
                { id, name: chat?.title ?? chat?.name ?? '新对话' } : undefined}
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
                    <button className="btn" onClick={() => start()}>创建新对话</button>
                </div> : chat && editor ? <ChatSettings key={id} chat={chat} locked={busy || running(chat)} save={save}
                    profile={profilesById.get(chat.agentId ?? chatScope(id))} library={() => setLibrary(chat.agentId ?? chatScope(id))}
                    close={() => open()}/> :
                    <>
                        {chat ? <Timeline key={id} name={chat.name} instructions={chat.instructions} messages={chat.messages}
                            nativeModels={data.capabilities.nativeModels} tasks={tasks} busy={busy} save={teamSave} quote={quote} active={active} focusTask={focusTask} jump={jump} onTeam={onTeam} /> :
                            <div className="solo-start">
                                <div className="solo-welcome"><Mariana/><h2>开始一段新对话</h2>
                                    <span>{draft.team ? '提交团队目标后，开工方案会出现在这里。' : '发送第一条消息后自动生成标题，稍后可修改。'}</span>
                                </div>
                                <SetupOptions setup={setup} profile={profile} change={value => {
                                    if (!selected) onRoute('new', true)
                                    setSetup(value)
                                }} busy={busy} library={() => setLibrary(setup.agentId ?? '')}/>
                                <div className="start-links"><Exercise/><button type="button" className="solo-team" onClick={() => onTeam()}>管理项目<ArrowRight size={13}/></button></div>
                            </div>}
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
                        {!compact && <Composer key={'input-' + id} draft={draft} change={value => {
                            if (!chat && !selected) onRoute('new', true)
                            setDrafts(prev => ({ ...prev, [id]: value }))
                        }} projects={state?.projects ?? []} engine={target.engine} busy={busy} invalid={invalid} pending={!!chat && running(chat)}
                            autonomous={hasAutonomy(target)} supportsAutonomy={data.capabilities.autonomous}
                            subteamSize={target.delegation?.members.length} nativeTeam={target.nativeTeam} supportsNativeTeam={supportsNativeTeam}
                            acp={data.capabilities.acp} onCancel={() => void save('cancel', { id, replyId: chat?.messages.at(-1)?.id })}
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
                            onPlan={(project, group, text, workflow) => teamActions(project, group, undefined, teamSave).onAuto(text, workflow)}
                            onWorkflowState={(project, group, fields) => teamActions(project, group, undefined, teamSave).onWorkflowState(fields)}
                            onSend={text => {
                                const external = target.engine !== 'offline'
                                const native = !!target.nativeTeam
                                if (native && (!external || !supportsNativeTeam)) return
                                if (external && !window.confirm('将向 ' + engines[target.engine] +
                                    ' 发送 Agent 名称、岗位职责、本次消息' + (chat ? '和本对话最近最多 8 轮成功问答' : '') + '，可能产生模型费用。' +
                                    (native ? delegationNotice([target], data.capabilities.nativeModels, true)
                                        : subteamNotice([target], true)) + '确认发送？')) return
                                void save(chat ? 'send' : 'start', { ...(chat ? { id, agentRevision: chat.agentRevision } : first), text, confirm: external,
                                    ...(native && { confirmNativeTeam: true }),
                                    ...(external && target.delegation && { confirmDelegation: true }),
                                    ...(external && hasAutonomy(target) && { confirmAutonomous: true }) })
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
                start({ engine: profile.engine, agentId: profile.id, name: profile.name, instructions: profile.instructions })
            }}/>}
    </div>
}
