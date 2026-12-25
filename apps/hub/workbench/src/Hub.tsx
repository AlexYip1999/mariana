import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Blocks, Database, Network, MessageSquare, Settings2, SquareTerminal, UsersRound } from 'lucide-react'
import { mountTools, type ToolPage } from '../../public/ui.mjs'
import type { Engine } from './model'
import { Chat, type ChatPreset } from './Chat'
import { Workbench } from './Workbench'
import { Hive } from './Hive'
import { DesktopBar } from './Desktop'
import { PreferencesDialog } from './PreferencesDialog'
import { useProjects } from './useProjects'
import { useAgents } from './useAgents'
import { keepDraft } from './drafts'
import './Hub.css'

const tabs = [
    ['chat', '会话', MessageSquare],
    ['hive', 'Agent 协作', Network],
    ['team', '组织管理', UsersRound],
    ['terminals', '终端', SquareTerminal],
    ['skills', '技能库', Blocks],
    ['memories', '角色记忆', Database],
] as const
type Page = typeof tabs[number][0] | 'teams'
type View = { tab: Page; team: string; chat: string; hive: string }
const resource = (tab: Page): tab is ToolPage => tab !== 'team' && tab !== 'chat' && tab !== 'hive'

function current(last: Omit<View, 'tab'> = { team: '', chat: '', hive: '' }): View {
    const hash = location.hash.slice(1)
    // The old /workbench/#project/group/task bookmarks still select their original session.
    if (/^[a-f0-9-]{36}(\/|$)/i.test(hash)) return { ...last, tab: 'team', team: hash }
    // Keep the fixed-flow bookmark and its editor under organization management.
    if (hash === 'teams') return { ...last, tab: 'teams' }
    if (hash.startsWith('team/')) return { ...last, tab: 'team', team: hash.slice(5) }
    if (hash.startsWith('chat/')) return { ...last, tab: 'chat', chat: hash.slice(5) }
    if (hash.startsWith('hive/')) return { ...last, tab: 'hive', hive: hash.slice(5) }
    const tab = tabs.find(([id]) => id === hash)?.[0] ?? (location.pathname === '/workbench/' ? 'team' : 'chat')
    return { tab, chat: tab === 'chat' ? '' : last.chat, team: tab === 'team' ? '' : last.team, hive: tab === 'hive' ? '' : last.hive }
}
function href(view: View) {
    const tab = view.tab
    const path = tab === 'team' || tab === 'chat' || tab === 'hive' ? view[tab] : ''
    return '/#' + tab + (path ? '/' + path : '')
}

// The resource manager also runs standalone in source-only installations. A
// shadow root lets it share this document, token and history without its global
// form handlers or reset CSS reaching either conversation pane.
type Destination = { team: string; task: string }
function Tools({ page, navigate, launch, destination }: {
    destination?: Destination
    page?: ToolPage; navigate: (page: ToolPage | 'team') => void; launch: (engine: Engine) => void
}) {
    const el = useRef<HTMLDivElement>(null)
    const controller = useRef<ReturnType<typeof mountTools>>(undefined)
    useLayoutEffect(() => {
        if (!page) { controller.current?.closeDialog(); return }
        if (!controller.current) {
            const root = el.current!.shadowRoot ?? el.current!.attachShadow({ mode: 'open' })
            root.innerHTML = '<link rel="stylesheet" href="/style.css"><main id="main"></main>' +
                '<dialog id="editor"></dialog><div id="notice" role="status" hidden></div>'
            controller.current = mountTools(root, page, { navigate, launch, draft: dirty => keepDraft('sequence', dirty || undefined) })
        } else controller.current.show(page)
    }, [page, navigate, launch])
    useLayoutEffect(() => {
        if (destination) controller.current?.locate(destination.team, destination.task)
    }, [destination])
    useEffect(() => () => { controller.current?.dispose(); controller.current = undefined }, [])
    return <div className="hub-tools" ref={el} />
}

export function Hub() {
    const [view, setView] = useState(() => current())
    const [destination, locate] = useState<Destination>()
    const [preferences, setPreferences] = useState(false)
    const [jump, setJump] = useState(0)
    const [resume, setResume] = useState<{ source: string; pin: (projectId: string, groupId: string) => void }>()
    // A detour through collaboration or resources does not end organization setup.
    useLayoutEffect(() => { if (view.tab === 'chat') setResume(undefined) }, [view.tab])
    const [launch, setLaunch] = useState<ChatPreset>()
    const directory = useAgents()
    const store = useProjects(directory.refresh)
    const pending = store.inbox.length
    const active = view.tab
    const selected = active === 'teams' ? 'team' : active
    const bar = useRef<HTMLDivElement>(null)
    const [bottom, setBottom] = useState(() => matchMedia('(max-width: 760px)').matches)
    useEffect(() => {
        const media = matchMedia('(max-width: 760px)')
        const update = () => setBottom(media.matches)
        media.addEventListener('change', update)
        return () => media.removeEventListener('change', update)
    }, [])
    const selection = useRef(view)
    const navigate = useCallback((tab: Page, path?: string, replace = false) => {
        const target = { ...selection.current, tab }
        if (tab === 'hive') target.hive = path ?? 'all'
        else if (path !== undefined && (tab === 'chat' || tab === 'team')) target[tab] = path
        const url = href(target)
        if (location.pathname + location.hash !== url) {
            if (replace) history.replaceState(null, '', url)
            else history.pushState(null, '', url)
        }
        selection.current = target
        setView(target)
    }, [])
    const showChat = useCallback((path: string, replace?: boolean) => navigate('chat', path, replace), [navigate])
    const showHive = useCallback((path: string, replace?: boolean) => navigate('hive', path, replace), [navigate])
    useLayoutEffect(() => {
        function shortcut(event: KeyboardEvent) {
            if (event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey ||
                document.querySelector('dialog[open]') || document.querySelector('.hub-tools')?.shadowRoot?.querySelector('dialog[open]')) return
            if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === ',') {
                event.preventDefault()
                setPreferences(true)
            }
            if (event.altKey && !event.ctrlKey && !event.metaKey && /^[1-6]$/.test(event.key)) {
                event.preventDefault()
                const [tab] = tabs[Number(event.key) - 1]
                navigate(tab)
                document.getElementById('tab-' + tab)?.focus()
            }
        }
        window.addEventListener('keydown', shortcut)
        return () => window.removeEventListener('keydown', shortcut)
    }, [navigate])
    const showTask = useCallback((path: string) => {
        setJump(n => n + 1)
        showChat(path)
    }, [showChat])
    const showTeam = useCallback((path?: string) => navigate('team', path), [navigate])
    const startChat = useCallback((engine: Engine, name?: string, instructions?: string, agentId?: string) => {
        setLaunch(last => ({ engine, name, instructions, agentId, seq: (last?.seq ?? 0) + 1 }))
        navigate('chat', 'new')
    }, [navigate])

    useLayoutEffect(() => {
        if (location.pathname === '/workbench/') history.replaceState(null, '', href(current()))
        const read = () => {
            selection.current = current(selection.current)
            setView(selection.current)
        }
        window.addEventListener('hashchange', read)
        return () => window.removeEventListener('hashchange', read)
    }, [])
    useLayoutEffect(() => {
        const title = active === 'teams' ? '顺序流程' : tabs.find(([id]) => id === active)![1]
        document.title = (active === 'hive' && (!view.hive || view.hive === 'all') ? '全局协作' : title)
            + (window.marianaDesktop ? ' · Mariana Desktop' : ' · Mariana Hub')
        bar.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }, [active, view.hive])
    function keyboard(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
        const offset = event.key === 'ArrowRight' || (!bottom && event.key === 'ArrowDown') ? 1
            : event.key === 'ArrowLeft' || (!bottom && event.key === 'ArrowUp') ? -1 : 0
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
            offset ? (index + offset + tabs.length) % tabs.length : -1
        if (next < 0) return
        event.preventDefault()
        const [id] = tabs[next]
        navigate(id)
        document.getElementById('tab-' + id)?.focus()
    }

    return <div className="hub" data-desktop={!!window.marianaDesktop || undefined}>
        {window.marianaDesktop && <DesktopBar projects={store.state?.projects ?? []} settings={() => setPreferences(true)}
            onTask={showTask} onTeam={showTeam} onMission={showHive}
            onOrder={(team, task) => { locate({ team, task }); navigate('teams') }}
            tabs={tabs.map(([id, name], index) => ({ name, hint: 'Alt + ' + (index + 1), action: () => navigate(id) }))} />}
        <header className="hub-header">
            <div className="hub-brand" title="Mariana Hub">
                <img alt="Mariana Hub" width="38" height="38" src="/mark.svg"/>
            </div>
            <div role="tablist" ref={bar} className="hub-tabs" aria-label="工作台"
                aria-orientation={bottom ? 'horizontal' : 'vertical'}>
                {tabs.map(([id, name, Icon], index) =>
                    <button key={id} type="button" role="tab" aria-label={name} id={'tab-' + id}
                        aria-selected={selected === id}
                        aria-controls={'panel-' + (resource(id) || (id === 'team' && active === 'teams') ? 'tools' : id)}
                        tabIndex={selected === id ? 0 : -1} title={name + ' · Alt+' + (index + 1)}
                        aria-keyshortcuts={'Alt+' + (index + 1)} onKeyDown={event => keyboard(event, index)}
                        onClick={() => navigate(id)}>
                        <Icon aria-hidden size={21} strokeWidth={1.8}/><span>{name}</span>
                        {!window.marianaDesktop && id === 'team' && pending > 0 && <small title={pending + ' 项待处理'}>{pending}</small>}
                    </button>)}
            </div>
            <button className="hub-settings" type="button" aria-label="外观与布局" title="外观与布局 · Ctrl+,"
                aria-keyshortcuts="Control+," onClick={() => setPreferences(true)}>
                <Settings2 size={21}/><span>设置</span>
            </button>
        </header>
        <div role="tabpanel" className="hub-pane" id="panel-chat" aria-labelledby="tab-chat" hidden={active !== 'chat'}>
            <Chat prepare={(path, source, pin) => { setResume({ source, pin }); showTeam(path ?? '') }} active={active === 'chat'} launch={launch} store={store} directory={directory} route={view.chat}
                onRoute={showChat} onTask={showTask} jump={jump} onTeam={showTeam}/>
        </div>
        <div role="tabpanel" className="hub-pane" id="panel-team" aria-labelledby="tab-team" hidden={active !== 'team'}>
            <Workbench pin={resume?.pin} resume={resume && ((projectId, groupId) => {
                resume.pin(projectId, groupId)
                showTask(resume.source)
            })} active={active === 'team'} route={view.team} onRoute={path => navigate('team', path)}
                onChat={member => startChat(member.engine, member.name, member.instructions, member.agentId)}
                profiles={directory.profiles} store={store}
                onConversation={showTask} />
        </div>
        <div role="tabpanel" className="hub-pane" id="panel-hive" aria-labelledby="tab-hive" hidden={active !== 'hive'}>
            <Hive active={active === 'hive'} store={store} onTask={showTask} onTeam={showTeam}
                chosen={view.hive} choose={showHive}/>
        </div>
        <div role="tabpanel" className="hub-pane" id="panel-tools" hidden={!resource(active)}
            aria-labelledby={resource(active) ? 'tab-' + selected : undefined}>
            <Tools destination={destination} page={resource(active) ? active : undefined} navigate={navigate} launch={startChat}/>
        </div>
        {preferences && <PreferencesDialog close={() => setPreferences(false)}/>}
    </div>
}
