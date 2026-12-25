import { useLayoutEffect, useState } from 'react'
import { ArrowRight, Check, ChevronDown, ContactRound, Trash2 } from 'lucide-react'
import { AgentResources, chatScope } from './AgentResources'
import { engines, type AgentProfile, type Engine } from './model'
import { keepDraft, readDraft } from './drafts'

const bytes = (text: string) => new TextEncoder().encode(text.trim()).length
export type Setup = { agentId?: string; name: string; instructions: string; engine: Engine; reuse: boolean }
export const defaults: Setup = { name: '', instructions: '', engine: 'offline', reuse: false }

export function setupError(setup: Setup, profile?: AgentProfile) {
    if (setup.reuse) return profile ? '' : '找不到原 Agent，请重新选择。'
    if (bytes(setup.name) > 256) return 'Agent 名称不能超过 256 个 UTF-8 字节。'
    return bytes(setup.instructions) > 4096 ? '岗位职责不能超过 4096 个 UTF-8 字节。' : ''
}

export function SetupOptions({ setup, profile, change, busy, library }: {
    setup: Setup; profile?: AgentProfile; change: (value: Setup) => void; busy: boolean; library: () => void
}) {
    const { reuse, agentId, name, instructions, engine } = setup
    const error = setupError(setup, profile)
    return <section className="start-options" aria-label="单聊设置">
        <div className="start-controls">
            <button type="button" disabled={busy} onClick={library} title="从 Agent 库选择">
                <ContactRound size={16}/><span>{reuse ? profile?.name || '重新选择 Agent' : name.trim() || '选择 Agent'}</span>
                <ChevronDown size={14}/>
            </button>
            <label className="solo-select">
                <select aria-label="执行引擎" value={reuse ? profile?.engine ?? engine : engine}
                    onChange={e => change({ ...setup, engine: e.target.value as Engine })} disabled={reuse || busy}>
                    {Object.entries(engines).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select><ChevronDown size={14}/>
            </label>
            {agentId && <button type="button" disabled={busy} onClick={() => change(defaults)}>重置</button>}
        </div>
        {reuse && profile && <p>共用此 Agent 的配置、技能和记忆。消息记录仅属于本次对话。</p>}
        <details>
            <summary>更多设置</summary>
            <fieldset disabled={busy}>
                {agentId && <label className="solo-reuse"><input type="checkbox" checked={reuse}
                    onChange={e => change({ ...setup, reuse: e.target.checked })}/>复用此 Agent 的配置、技能与记忆</label>}
                {agentId && !reuse && <p>独立副本只复制名称、引擎和职责。</p>}
                <label>Agent 名称（可选）<input value={reuse ? profile?.name ?? name : name} disabled={reuse}
                    placeholder="助手" autoComplete="off" onChange={e => change({ ...setup, name: e.target.value })}/></label>
                <label>岗位职责<textarea rows={3} value={reuse ? profile?.instructions ?? instructions : instructions}
                    disabled={reuse} placeholder="可选，描述职责和回答偏好" onChange={e => change({ ...setup, instructions: e.target.value })}/></label>
            </fieldset>
        </details>
        {error && <p role="alert">{error}</p>}
    </section>
}

type Base = { title: string; agentId?: string; instructions: string }
type Edit = { name: string; instructions: string; base: Base }
export function ChatSettings({ chat, profile, locked, save, close, library }: {
    chat: { id: string; title?: string; name: string; engine: Engine; instructions: string; agentId?: string }
    profile?: AgentProfile; locked: boolean; close: () => void; library: () => void
    save: (action: 'configure' | 'remove', fields: Record<string, unknown>) => void
}) {
    const key = 'config/' + chat.id
    const linked = !!chat.agentId || !!profile?.shared
    const current = { title: chat.title ?? chat.name, instructions: chat.instructions, agentId: chat.agentId }
    const fresh = { name: current.title, instructions: current.instructions, base: current }
    const [edit, set] = useState(() => readDraft<Edit>(key) ?? fresh)
    const { name, instructions, base } = edit
    const title = name.trim()
    const collision = base.agentId !== current.agentId ||
        (base.title !== current.title && title !== base.title && title !== current.title) ||
        (!linked && base.instructions !== current.instructions && instructions.trim() !== base.instructions && instructions.trim() !== current.instructions)
    const invalid = bytes(title) > 256 ? '对话标题不能超过 256 个 UTF-8 字节。' :
        !linked && bytes(instructions) > 4096 ? '岗位职责不能超过 4096 个 UTF-8 字节。' : ''
    const unsaved = name !== base.title || instructions !== base.instructions
    useLayoutEffect(() => { keepDraft(key, unsaved ? edit : undefined) }, [key, unsaved, edit])
    const disabled = locked || !!invalid || collision || !title
    return <div className="solo-settings">
        <form aria-label="对话配置" data-unsaved={unsaved} onReset={() => { keepDraft(key); set(fresh) }} onSubmit={e => {
            e.preventDefault()
            if (!disabled) save('configure', { id: chat.id, base, title, ...(!linked && { instructions: instructions.trim() }) })
        }}>
            <h2>对话配置</h2>
            <div className="solo-profile"><span>{linked ? '关联 Agent' : '独立 Agent'} · {profile?.name ?? chat.name}</span>
                <button type="button" disabled={locked} onClick={library}>管理档案<ArrowRight size={13}/></button>
            </div>
            <div className="solo-settings-row">
                <label>对话标题<input required value={name} onChange={e => set({ ...edit, name: e.target.value })} disabled={locked} autoComplete="off"/></label>
                <label>执行引擎<select disabled value={chat.engine}><option value={chat.engine}>{engines[chat.engine]}</option></select></label>
            </div>
            <p>修改标题只影响本次对话。如需更换引擎，请新建对话。</p>
            <label>岗位职责<textarea rows={4} value={linked ? profile?.instructions ?? chat.instructions : instructions}
                disabled={locked || linked} onChange={e => set({ ...edit, instructions: e.target.value })}/></label>
            <AgentResources scope={chat.agentId ?? chatScope(chat.id)} disabled={locked}/>
            {collision && <div role="alert">其他窗口已修改了配置。当前草稿仍保留，请核对后选择。
                <p>最新标题　{current.title}</p>
                {!linked && <p>最新职责　{current.instructions || '未填写'}</p>}
                <button className="btn" type="button" disabled={locked} onClick={() => set(fresh)}>加载最新配置</button>
                {base.agentId === chat.agentId && <button className="btn" type="button" disabled={locked} onClick={() => set({
                    name: title === base.title ? current.title : name,
                    instructions: instructions.trim() === base.instructions ? current.instructions : instructions, base: current,
                })}>保留我的修改</button>}
            </div>}
            {invalid && <p role="alert">{invalid}</p>}
            <footer>
                <button className="btn ghost" type="button" disabled={locked} onClick={() => {
                    if (window.confirm('删除对话「' + current.title + '」及其全部单聊消息？此操作无法撤销。团队任务将继续保留和执行。' +
                        (linked ? '共享 Agent 档案及资料将保留。' : ''))) save('remove', { id: chat.id, keepTasks: true })
                }}><Trash2 size={14}/>删除对话</button>
                <button className="btn" type="button" disabled={locked} onClick={() => { keepDraft(key); close() }}>取消</button>
                <button className="btn primary" type="submit" disabled={disabled}><Check size={15}/>保存配置</button>
            </footer>
        </form>
    </div>
}
