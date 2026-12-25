import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Activity, Bell, ChevronLeft, ChevronRight, Menu, PanelsTopLeft, Search, X } from 'lucide-react'
import { hubRequest, stages, taskPriority, type Project } from './model'

type Status = {
    conversations: { id: string; name: string }[]
    missions: { id: string; name: string; title: string; stage: string }[]
    orders: { team: string; name: string; id: string; stage: string; title: string; method?: string; role?: string }[]
    resume: boolean; missingChat?: boolean
    version: string; online: boolean; incomplete: boolean; notifications: boolean
    waiting: number; active: number; sequential: number; projects: number; chats: string[]
}
type Command = { name: string; hint: string; action: () => void }
type Props = { projects: Project[]; tabs: Command[]; settings: () => void; onTask: (path:string) => void; onTeam: (path:string) => void }
declare global {
    interface Window {
        marianaDesktop?: {
            remember: (id: string) => void
            resume: (value: boolean) => Promise<boolean>
            dirty: (hasDrafts: boolean) => void
            state: () => Promise<Status>
            restart: () => Promise<void>
            theme: (dark: boolean) => Promise<void>
            menu: () => Promise<void>
            newWindow: () => Promise<void>
            monitor: () => Promise<void>
            onSync: (cb: (scope: 'chat' | 'project') => void) => () => void
            exportText: (text: string) => Promise<'saved' | 'cancelled' | 'failed'>
            exportTeam: (id: string) => Promise<'saved' | 'cancelled' | 'failed'>
            onState: (cb: (status: Status) => void) => () => void
        }
    }
}

export function DesktopBar({ tabs, projects, settings, onTask, onTeam, onMission, onOrder }: Props & {
    onMission: (task: string) => void; onOrder: (team: string, task: string) => void
}) {
    const desktop = window.marianaDesktop!
    const [missing, setMissing] = useState(false)
    const [status, show] = useState<Status>()
    const [mode, setMode] = useState<'search' | 'inbox' | 'running'>()
    useLayoutEffect(() => {
        const root = document.documentElement
        const update = () => void desktop.theme(root.dataset.theme === 'dark')
        const observer = new MutationObserver(update)
        observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
        update()
        void desktop.state().then(state => { show(state); setMissing(!!state.missingChat) })
        const cancel = desktop.onState(show)
        return () => { observer.disconnect(); cancel() }
    }, [desktop])
    useEffect(() => {
        const shortcut = (e: KeyboardEvent) => {
            if (!e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing ||
                document.querySelector('dialog[open]') || document.querySelector('.hub-tools')?.shadowRoot?.querySelector('dialog[open]')) return
            if (e.code === 'KeyP' || e.code === 'KeyI') {
                e.preventDefault()
                setMode(e.code === 'KeyP' ? 'search' : 'inbox')
            }
        }
        window.addEventListener('keydown', shortcut)
        return () => window.removeEventListener('keydown', shortcut)
    }, [])
    const count = projects.flatMap(p => p.tasks).filter(t => !t.nextId && taskPriority(t) === 0).length
    const destinations: Command[] = []
    for (const chat of status?.conversations ?? []) destinations.push({
        name: chat.name, hint: '会话 · ' + chat.id.slice(-6), action: () => onTask(chat.id),
    })
    for (const task of status?.missions ?? []) destinations.push({
        name: task.title, hint: 'Agent 协作 · ' + task.name + ' · ' + task.id.slice(-6),
        action: () => onMission(task.id),
    })
    for (const order of status?.orders ?? []) destinations.push({
        name: order.title, hint: order.name + ' · ' + order.id.slice(-6) +
            (order.stage === 'waiting' ? ' · 等待 ' + order.role + ' 的 ' + order.method + ' 上线' : ' · 顺序流程'),
        action: () => onOrder(order.team, order.id),
    })
    const mixed = destinations.length > 1
    const blocked = status?.orders?.filter(o => o.stage === 'waiting').length ?? 0
    const running = (status?.active ?? 0) - blocked
    const label = !status ? '连接中' : !status.online ? '宿主断开 · 重启' : status.active ?
        [running > 0 && running + ' 项执行中', blocked > 0 && blocked + ' 项等待条件'].filter(Boolean).join(' · ') :
        status.incomplete ? '部分记录不可用' : '本机在线'
    return <>
        <div className="desktop-top" aria-label="桌面工具栏">
            <div className="desktop-brand">
                <button title="客户端菜单" aria-label="客户端菜单" onClick={() => void desktop.menu()}><Menu size={16}/></button>
                <img src="/mark.svg" alt="" width="22" height="22"/>Mariana
                <button title="后退" aria-label="后退" onClick={() => history.back()}><ChevronLeft size={16}/></button>
                <button title="前进" aria-label="前进" onClick={() => history.forward()}><ChevronRight size={16}/></button>
            </div>
            <button className="desk-search" onClick={() => setMode('search')} aria-label="快速打开">
                <Search size={14}/>搜索会话、项目或任务<kbd>Ctrl P</kbd>
            </button>
            <div className="desktop-live">
                <button title="在新窗口打开" aria-label="新建窗口" onClick={() => void desktop.newWindow()}><PanelsTopLeft size={15}/></button>
                <button data-ready={status?.online && !status.incomplete}
                    title={status?.incomplete ? '部分记录不可用，执行数量可能不完整' : label}
                    aria-label={status && !status.online ? '重启客户端恢复执行' : mixed ? '查看执行中的工作' :
                        status?.sequential ? '查看顺序流程' : status?.chats?.length ? '查看执行中的会话' : '查看全局协作'}
                    onClick={() => {
                        if (status && !status.online) void desktop.restart()
                        else if (mixed) setMode('running')
                        else if (status?.chats?.length && !leaveSettings()) return
                        else (destinations[0] ?? tabs[1]).action()
                    }}>
                    {status?.active ? <Activity size={15}/> : <i/>}
                    {label}
                </button>
                <button aria-label="打开待办" title="待我处理 · Ctrl I" onClick={() => setMode('inbox')}>
                    <Bell size={15}/>{count || ''}
                </button>
            </div>
        </div>
        {missing && <button className="resume-notice" role="status" onClick={() => setMissing(false)}>
            上次会话已不存在，已返回会话列表。关闭
        </button>}
        {mode && <Palette key={mode} inbox={mode === 'inbox'} tabs={tabs} settings={settings}
            onTask={onTask} onTeam={onTeam}
            running={mode === 'running' ? destinations : undefined}
            projects={projects} close={() => setMode(undefined)}/>}
    </>
}

function leaveSettings() {
    const form = document.querySelector<HTMLFormElement>('.solo-settings form[data-unsaved=true]')
    if (!form) return true
    if (!window.confirm('对话配置有未保存的修改。放弃修改并打开所选内容？')) return false
    form.reset()
    return true
}

function Palette({ tabs, projects, settings, inbox, close, running, onTask, onTeam }: Props & { inbox: boolean; close: () => void; running?: Command[] }) {
    const dialog = useRef<HTMLDialogElement>(null)
    const [search, query] = useState('')
    const [index, pick] = useState(0)
    const [chats, setChats] = useState<Command[]>([])
    const [error, fail] = useState(false)
    useLayoutEffect(() => {
        const node = dialog.current!
        node.showModal()
        return () => node.close()
    }, [])
    useEffect(() => {
        if (inbox || running) return
        let open = true
        void hubRequest<{chats: {name:string; title?:string; id:string}[]}>('chat.list').then(data => {
            if (open) setChats(data.chats.map(c => ({ name: c.title ?? c.name, hint: '会话 · ' + c.name, action: () => onTask(c.id) })))
        }).catch(() => fail(true))
        return () => { open = false }
    }, [inbox, onTask, running])
    const tasks = projects.flatMap(p => p.tasks.filter(t => !t.nextId &&
        (!inbox || taskPriority(t) === 0)).map(t => ({
            name: t.text, hint: p.name + ' · ' + stages[t.stage],
            action: () => t.conversationId ? onTask(t.conversationId + '/' + t.id) :
                onTeam(p.id + '/' + t.groupId + '/' + t.id),
        })))
    const items = running ?? (inbox ? tasks : [
        ...tabs, { name: '外观与布局', hint: 'Ctrl ,', action: settings }, ...chats,
        ...projects.map(p => ({ name: p.name, hint: '项目', action: () => onTeam(p.id) })),
        ...tasks,
    ])
    const matches = items.filter(item => (item.name + ' ' + item.hint).toLowerCase().includes(search.trim().toLowerCase()))
    const current = Math.min(index, matches.length - 1)
    function run(item: Command) {
        if (item.action !== settings && !leaveSettings()) return
        close()
        item.action()
    }
    return <dialog ref={dialog} className="workbench-dialog desktop-commands" aria-label={running ? '执行中的工作' : inbox ? '待我处理' : '快速打开'}
        onCancel={close} onKeyDown={e => {
            if (e.key === 'Enter' && e.target instanceof HTMLInputElement && current >= 0 && !e.nativeEvent.isComposing) run(matches[current])
            if (matches.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
                e.preventDefault()
                const next = (current + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
                pick(next)
                dialog.current?.querySelectorAll('nav button')[next]?.scrollIntoView({ block: 'nearest' })
            }
        }}>
        <header><Search size={18}/>
            <input autoFocus aria-label="筛选结果" placeholder={inbox ? '筛选待批准和待验收的任务' : '搜索会话、项目、任务或功能'}
                value={search} onChange={e => { query(e.target.value); pick(0) }}/>
            <button onClick={close} aria-label="关闭快速面板"><X size={17}/></button>
        </header>
        {error && <p role="alert">会话列表加载失败。</p>}
        <nav>{matches.map((item, i) => <button key={i} aria-current={current === i || undefined}
            onClick={() => run(item)} title={item.name}><strong>{item.name}</strong><small>{item.hint}</small></button>)}
            {!matches.length && <p>{inbox && !search ? '暂无需要批准或验收的任务' : '没有匹配结果'}</p>}
        </nav>
    </dialog>
}
