import { useState } from 'react'
import type { Draft } from './Composer'
import { Modal } from './Dialogs'
import { CopyButton } from './MessageBody'
import { keepDraft, readDraft, useDraftKeys } from './drafts'

type Part = 'personal' | 'goal' | 'config'
type Entry = { id: string; part: Part; text: string }
const labels = { personal: '未发送消息', goal: '团队目标', config: '未保存的对话配置' }

// A removed chat no longer has a composer. Keep its local inputs reachable even
// after navigating elsewhere. Never reconstruct history or submit on recovery.
export function DraftRecovery({ chats, target, drafts, resolve }: {
    chats: {id: string}[]
    target?: {id: string; name: string}
    drafts: Record<string, Draft>
    resolve: (id: string, part: 'personal' | 'goal', destination?: string) => void
}) {
    const [open, show] = useState(false)
    const live = new Set(chats.map(c => c.id))
    const entries: Entry[] = []
    for (const [id, draft] of Object.entries(drafts)) {
        if (id === 'new' || live.has(id)) continue
        for (const part of ['personal', 'goal'] as const) {
            if (draft[part]?.trim()) entries.push({ id, part, text: draft[part] })
        }
    }
    for (const key of useDraftKeys()) {
        if (!key.startsWith('config/') || key.startsWith('config/new/')) continue
        const id = key.slice('config/'.length)
        const data = readDraft<{name: string; instructions: string}>(key)
        if (data && !live.has(id)) entries.push({ id, part: 'config', text: data.name + '\n' + data.instructions })
    }
    if (!entries.length) return null
    return <>
        <div className="recovery-strip" role="status">已删除会话留有 {entries.length} 份本地草稿
            <button type="button" onClick={() => show(true)}>找回草稿</button>
        </div>
        {open && <Modal title="找回本窗口的草稿" busy={false} close={() => show(false)}>
            <div className="recovery-list">
                <p>仅保留未提交的输入，关闭窗口后无法恢复。可先打开或新建会话，再将文字移入空白草稿。</p>
                {entries.map(({ id, part, text }) => <section key={id + part}>
                    <strong>{labels[part]} · {id.slice(-6)}</strong>
                    <pre tabIndex={0}>{text}</pre>
                    <div>
                        <CopyButton text={text} label="复制内容"/>
                        {part !== 'config' && target && <button className="btn primary" type="button"
                            disabled={!!drafts[target.id]?.[part]}
                            onClick={() => { resolve(id, part, target.id); show(false) }}>
                            {drafts[target.id]?.[part] ? '当前已有草稿' : '移入「' + target.name + '」草稿'}
                        </button>}
                        <button className="btn" type="button" onClick={() => {
                            if (!confirm('丢弃这份本地草稿？丢弃后无法恢复。')) return
                            if (part === 'config') keepDraft('config/' + id)
                            else resolve(id, part)
                            if (entries.length === 1) show(false)
                        }}>丢弃草稿</button>
                    </div>
                </section>)}
            </div>
        </Modal>}
    </>
}
