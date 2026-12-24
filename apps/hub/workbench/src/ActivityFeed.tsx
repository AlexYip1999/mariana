import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ChevronDown, CornerUpLeft, Pause, Play, X } from 'lucide-react'
import { activityRows, type ActivityRow } from './activity'
import type { Message } from './Timeline'
import type { Task } from './model'
import { useProgress, useTaskProgress } from './useProgress'
import './ActivityFeed.css'

const clock = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
const replyStatus = { running: '执行中', done: '已完成', cancelled: '已取消', failed: '执行失败' }

export function MessageActivity({ message, supervisor, active }: { message: Message; supervisor: string; active: boolean }) {
    const live = message.status === 'running'
    const progress = useProgress(active && live ? message.progressId : undefined, message.progress)
    const rows = activityRows([{ supervisor, record: { ...message, progress } }])
    return <ActivityFeed rows={rows} live={live} active={active} status={replyStatus[message.status]} />
}

export function TaskActivity({ task, active, status }: { task: Task; active: boolean; status: string }) {
    const { steps } = useTaskProgress(task)
    const rows = activityRows(steps.map((record, i) => ({
        record, supervisor: record.name,
        order: steps.length > 1 ? record.id || '工单 ' + (i + 1) : undefined,
    })))
    return <ActivityFeed rows={rows} live={task.stage === 'running'} active={active} status={status} />
}

type Replay = { count: number; paused: boolean }

function ActivityFeed({ rows, live, active, status }: { rows: ActivityRow[]; live: boolean; active: boolean; status: string }) {
    const [open, setOpen] = useState(true)
    const [follow, setFollow] = useState(true)
    const [onlyReturns, setOnlyReturns] = useState(false)
    const [replay, setReplay] = useState<Replay>()
    const list = useRef<HTMLOListElement>(null)
    const reveal = useRef(false)
    const returned = rows.filter(row => row.kind === 'returned')
    const shown = replay ? rows.slice(0, replay.count) : onlyReturns ? returned : rows
    const mode = live ? 'live' : !replay ? 'history' : replay.paused ? 'paused' : 'replay'

    // Replay only a prefix of the archived events. The task, its delivery
    // and the live stream are independent of this local playback cursor.
    useEffect(() => {
        if (!open || !active || live || !replay || replay.paused) return
        const next = replay.count + 1
        const timer = window.setTimeout(() => {
            setReplay(next < rows.length ? { count: next, paused: false } : undefined)
        }, 900)
        return () => window.clearTimeout(timer)
    }, [active, open, live, replay, rows.length])

    useLayoutEffect(() => {
        if (!active || !list.current) return
        if (follow) list.current.scrollTop = list.current.scrollHeight
        if (reveal.current) {
            list.current.parentElement?.scrollIntoView({ block: 'nearest' })
            reveal.current = false
        }
    }, [active, follow, open, shown.length, mode, onlyReturns])

    function show(view: 'all' | 'returns' | 'replay' | 'closed') {
        // Only an explicit change of view may move the outer conversation.
        reveal.current = view !== 'closed'
        setFollow(true)
        setOpen(view !== 'closed')
        setOnlyReturns(view === 'returns')
        setReplay(view === 'replay' ? { count: 1, paused: false } : undefined)
    }

    if (!rows.length) return null
    const latest = rows[rows.length - 1]
    return <section className="activity-feed" aria-label="协作动态" data-mode={mode}>
        <div className="activity-toolbar">
            <button type="button" aria-expanded={open} aria-label={open ? '收起协作动态' : '展开协作动态'}
                onClick={() => show(open ? 'closed' : 'all')}>
                <ChevronDown size={14} aria-hidden/>协作动态
            </button>
            <span className="activity-count">{replay ? '回放 ' + replay.count + '/' + rows.length :
                onlyReturns ? '退回意见 · ' + returned.length + ' 条' : status + ' · ' + rows.length + ' 条'}</span>
            {open && !follow && <button type="button" onClick={() => setFollow(true)}>
                <ArrowDown size={13} aria-hidden/>回到最新
            </button>}
            {!replay && !!returned.length && <button type="button" className="activity-returns"
                aria-pressed={onlyReturns} aria-label={onlyReturns ? '查看全部动态' : '查看退回意见'}
                onClick={() => show(onlyReturns ? 'all' : 'returns')}>
                <CornerUpLeft size={13} aria-hidden/>{onlyReturns ? '全部动态' : returned.length + ' 次退回'}
            </button>}
            {replay ? <>
                <button type="button" onClick={() => setReplay({ ...replay, paused: !replay.paused })}>
                    {replay.paused ? <><Play size={13} aria-hidden/>继续回放</> : <><Pause size={13} aria-hidden/>暂停回放</>}
                </button>
                <button type="button" aria-label="退出回放" title="退出回放" onClick={() => show('all')}><X size={14} aria-hidden/></button>
            </> : !live && rows.length > 1 && <button type="button" title="按历史顺序回放，不会重新执行任务"
                onClick={() => show('replay')}>
                <Play size={13} aria-hidden/>回放过程
            </button>}
        </div>
        {!open && <div className="activity-latest">
            <time dateTime={latest.at}>{clock.format(new Date(latest.at))}</time>
            <span>{latest.from}{latest.to && ' → ' + latest.to} · {latest.label}</span>
        </div>}
        {replay && <div className="activity-seek">
            <input type="range" min="1" max={rows.length} value={replay.count} aria-label="回放进度"
                aria-valuetext={'第 ' + replay.count + ' 条，共 ' + rows.length + ' 条'}
                onChange={event => {
                    setFollow(true)
                    setReplay({ count: event.currentTarget.valueAsNumber, paused: true })
                }}/>
        </div>}
        {open && <ol ref={list} tabIndex={0} aria-label="协作动态明细" data-reserve={!!replay && rows.length > 7 || undefined}
            onScroll={({ currentTarget: el }) => {
                if (el.clientHeight) setFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 10)
            }}>
            {shown.map(row => <li key={row.key} data-kind={row.kind} data-order={row.order} data-attempt={row.attempt}>
                <time dateTime={row.at}>{clock.format(new Date(row.at))}</time>
                <div>
                    {row.order && <span className="activity-order">{row.order}</span>}
                    <b>{row.from}</b>{row.to && <> → <b>{row.to}</b></>}
                    <span className="activity-label">{row.label}</span>
                    {row.detail && <div className="activity-detail">{row.detail}</div>}
                </div>
            </li>)}
        </ol>}
    </section>
}
