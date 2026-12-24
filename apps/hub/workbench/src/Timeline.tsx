import { Mariana } from './Mariana'
import { memo, useLayoutEffect, useRef } from 'react'
import { Bot, LoaderCircle, Quote } from 'lucide-react'
import { Subteam } from './Subteam'
import type { Capabilities, Coordination, Delegation, SubtaskProgress, TeamEntry } from './model'
import { TeamTurn } from './TeamTurn'
import { NativeReceipts } from './NativeDelegation'
import { MessageActivity } from './ActivityFeed'
import { MessageBody, PreviewButton } from './MessageBody'

export type Message = SubtaskProgress & {
    id: string
    requestId?: string
    role: 'user' | 'assistant'
    text: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    nativeTeam?: boolean
    children?: string[]
    model?: string
    delegation?: Delegation
    delegated?: string[]
    coordination?: Coordination
    at: string
}
type Entry = { at: string } & ({ message: Message } | TeamEntry)

const clock = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })

function history(messages: Message[], tasks: TeamEntry[]): Entry[] {
    // Reply timestamps change when the engine finishes. Keep each reply next to
    // its prompt, even when a team job started while the reply was pending.
    const entries: Entry[] = messages.map((message, i) => ({
        at: message.role === 'assistant' ? messages[i - 1].at : message.at, message,
    }))
    for (const entry of tasks.slice().reverse()) entries.push({ ...entry, at: entry.task.createdAt })
    return entries.sort((a, b) => a.at.localeCompare(b.at))
}

type Props = {
    name: string
    instructions: string
    messages: Message[]
    tasks: TeamEntry[]
    nativeModels?: Capabilities['nativeModels']
    active: boolean
    focusTask?: string
    jump: number
    busy: boolean
    save: (action: string, input: Record<string, unknown>, recipients?: string[]) => void
    quote: (target: 'goal' | 'personal', text: string) => void
    onTeam: (path: string) => void
}

export const Timeline = memo(function Timeline({ name, instructions, messages, tasks, nativeModels, active, focusTask, jump, busy, save, quote, onTeam }: Props) {
    const area = useRef<HTMLDivElement>(null)
    const entries = history(messages, tasks)
    const last = entries.at(-1)
    const latest = !last ? '' : 'message' in last ? last.message.id + last.message.status : last.task.id
    const visible = useRef({ latest: '', focus: '' })
    const follow = useRef(true)
    const progress = last && 'message' in last && (last.message.progressId || last.message.progress) ? last.message : undefined
    const running = progress?.status === 'running' ? progress.id : undefined
    useLayoutEffect(() => {
        const element = area.current
        if (!element || !active) return
        const previous = visible.current
        const focus = focusTask + '/' + jump
        if (focusTask && previous.focus !== focus) {
            const target = Array.from(element.children).find(child => child.getAttribute('data-task-id') === focusTask)
            if (target instanceof HTMLElement) {
                target.focus({ preventScroll: true })
                target.scrollIntoView({ block: 'start' })
                visible.current = { latest, focus }
                return
            }
        }
        if (previous.latest !== latest) {
            if (element.lastElementChild?.hasAttribute('data-task-id')) element.lastElementChild.scrollIntoView({ block: 'start' })
            else if (!progress || previous.latest !== progress.id + 'running' || follow.current) {
                follow.current = true
                element.scrollTop = element.scrollHeight
            }
        }
        visible.current = { latest, focus: focusTask ? previous.focus : '' }
    }, [active, focusTask, jump, latest, progress, tasks])
    // A new progress panel can appear between polls. Keep it visible only
    // while the reader is already following the end of this conversation.
    useLayoutEffect(() => {
        const element = area.current
        if (!active || !running || !element?.lastElementChild) return
        const observer = new ResizeObserver(() => {
            if (follow.current) element.scrollTop = element.scrollHeight
        })
        observer.observe(element.lastElementChild)
        return () => observer.disconnect()
    }, [active, running])
    return <div role="log" aria-label="对话记录" className="solo-log" ref={area}
        onScroll={({ currentTarget: el }) => {
            if (el.clientHeight) follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 12
        }}>
        {!last && <div className="solo-greeting">
            <Mariana/>
            <h2>{name}</h2>
            <p>{instructions || '先和 Agent 讨论，或打开团队模式，让项目助理拆单。'}</p>
        </div>}
        {entries.map(entry => {
            if ('task' in entry) {
                const { project, task } = entry
                return <TeamTurn key={task.id} project={project} task={task} busy={busy} save={save}
                    nativeModels={nativeModels} active={active} focus={focusTask === task.id ? jump : undefined}
                    onQuote={text => quote('personal', text)} onProject={() => onTeam(project.id + '/' + task.groupId)} />
            }
            const { message } = entry
            const own = message.role === 'user'
            return <article key={message.id} data-own={own || undefined} data-status={message.status}>
                <header>{!own && <span className="message-avatar"><Bot size={17}/></span>}<strong>{own ? '你' : name}</strong>
                    <time dateTime={message.at} title={new Date(message.at).toLocaleString('zh-CN')}>{clock.format(new Date(message.at))}</time>
                    {!own && message.status === 'done' && <PreviewButton text={message.text} name="回复"/>}
                    {message.status === 'done' && <button className="solo-quote" disabled={busy}
                        onClick={() => quote('goal', message.text)}><Quote size={13}/>引用到团队</button>}
                </header>
                {message.status === 'running' ? <p className="solo-wait"><LoaderCircle size={14}/>正在回复…</p> :
                    message.status === 'done' ? <MessageBody text={message.text}/> : <p>{message.text}</p>}
                {!own && <Subteam record={message} supervisor={name} visible={active} />}
                {!own && <NativeReceipts ids={message.children}/>}
                {!own && (message.progressId || message.progress) && <MessageActivity message={message} supervisor={name} active={active} />}
            </article>
        })}
    </div>
})
