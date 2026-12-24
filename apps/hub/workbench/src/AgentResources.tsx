import { useWindowDraft } from './drafts'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, Check, Copy, Search, Trash2 } from 'lucide-react'
import { Modal } from './Dialogs'
import { engines, hubRequest, shortAgentId, type Engine } from './model'
import './AgentResources.css'

type Skill = { id: string; name: string; terminals: string[]; different: boolean }
type Memory = { id: string; scope: string; text: string }
type Inventory = {
    contextRevision: string
    agents: { scope: string; label: string; engine: Engine; shared?: boolean }[]
    bindings: Record<string, string[]>
    memories: Memory[]
    skills: Skill[]
    teams: { id: string; name: string; steps: { role: string; members: { label: string }[] }[] }[]
}

export { chatScope, memberScope } from './model'
const inventory = () => hubRequest<Inventory>('index')
const errorMessage = (e: unknown) => e instanceof Error ? e.message : '无法读取本机资料。'

// Ask only after the underlying paid operation has been confirmed. A previous
// selection is never reused for another send, approval, or revision.
export async function confirmResources(scopes: string[], autonomous = false) {
    const route = location.hash
    let data: Inventory
    try { data = await inventory() }
    catch (err) {
        // Resource lookup failures must not prevent an otherwise valid, text-only request.
        if (location.hash === route && window.confirm('暂时无法读取技能和记忆。是否继续执行已确认的操作，不附带资料？')) return { includeContext: false }
        throw err
    }
    if (location.hash !== route) throw new Error('已离开原会话，未发送。')
    const summaries = data.agents.filter(agent => agent.engine !== 'offline' && scopes.includes(agent.scope))
        .flatMap(({ scope, engine }) => {
            const skills = data.bindings[scope] ?? []
            const memories = data.memories.filter(m => m.scope === scope).length
            if (!skills.length && !memories) return []
            return [owner(data, scope).replace(/\s+/g, ' ') + '（' + engines[engine] + '） · ' +
                skills.length + ' 个技能，' + memories + ' 条记忆']
        })
    const question = autonomous
        ? '是否授权以下候选成员在本次执行中使用各自的技能正文和记忆？仅发送给实际接单者。'
        : '本次是否将技能正文和记忆发送给对应的外部 Agent？'
    const includeContext = !!summaries.length && window.confirm(question + '\n\n' + summaries.join('\n') +
        '\n\n「确定」附带各自的资料。「取消」仍执行已确认的操作，但不附带资料。')
    return includeContext ? { includeContext, contextRevision: data.contextRevision } : { includeContext }
}

function owner(data: Inventory, scope: string) {
    const agent = data.agents.find(item => item.scope === scope)
    if (agent) {
        if (agent.shared) return '共享 Agent · ' + agent.label + ' · ' + shortAgentId(scope)
        if (!scope.startsWith('chat/')) return '团队 · ' + agent.label
        const sharedName = data.agents.some(item => item !== agent && item.scope.startsWith('chat/') && item.label === agent.label)
        return '单聊 · ' + agent.label + (sharedName ? ' · ' + scope.split('/')[1].slice(0, 8) : '')
    }
    const [id, role] = scope.split('/')
    const team = data.teams.find(t => t.id === id)
    const step = team?.steps.find(s => s.role === role)
    return team && step ? team.name + ' · ' + step.members.map(member => member.label).join(' / ') : scope
}

export function AgentResources({ scope, disabled }: { scope: string; disabled?: boolean }) {
    const [open, setOpen] = useState(false)
    useEffect(() => {
        if (!open) return
        const close = () => setOpen(false)
        window.addEventListener('hashchange', close)
        return () => window.removeEventListener('hashchange', close)
    }, [open])
    return <>
        <button type="button" className="btn agent-resources-open" disabled={disabled}
            onClick={() => setOpen(true)}><BookOpen size={15} aria-hidden />技能与记忆</button>
        {open && createPortal(<Editor key={scope} scope={scope} close={() => setOpen(false)} />, document.body)}
    </>
}

function Editor({ scope, close }: { scope: string; close: () => void }) {
    const [data, setData] = useState<Inventory>()
    const [selected, setSelected] = useState<string[]>([])
    const [filter, setFilter] = useState('')
    const [mode, setMode] = useState<'skills' | 'memories'>('skills')
    const [draft, setDraft] = useState('')
    useWindowDraft(!!draft.trim())
    const [source, setSource] = useState('')
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [busy, setBusy] = useState(false)
    useEffect(() => {
        let active = true
        inventory().then(result => {
            if (!active) return
            setData(result)
            setSelected(result.bindings[scope] ?? [])
        }).catch(e => { if (active) setError(errorMessage(e)) })
        return () => { active = false }
    }, [scope])
    function reset() { setNotice(''); setError('') }
    async function save(op: 'setBindings' | 'saveMemory' | 'deleteMemory', fields: Record<string, unknown>, success: string) {
        if (busy) return
        reset()
        setBusy(true)
        try {
            await hubRequest(op, fields)
            if (op === 'saveMemory') {
                if (fields.text === draft.trim()) setDraft('')
                setSource('')
            }
            const updated = await inventory()
            setData(updated)
            if (op === 'setBindings') setSelected(updated.bindings[scope] ?? [])
            setNotice(success)
        } catch (err) { setError(errorMessage(err)) }
        finally { setBusy(false) }
    }
    const agent = data?.agents.find(item => item.scope === scope)
    const memories = data?.memories.filter(m => m.scope === scope) ?? []
    const others = data?.memories.filter(m => m.scope !== scope) ?? []
    const original = others.find(m => m.id === source)
    const duplicate = (text: string) => memories.some(m => m.text === text)
    const overLimit = new TextEncoder().encode(draft.trim()).length > 2048
    const ids = new Set(data?.skills.map(skill => skill.id))
    const saved = new Set(data?.bindings[scope])
    const missing = [...saved].filter(id => !ids.has(id))
    const skills = [
        ...missing.map(id => ({ id, name: id, terminals: [], different: false })),
        ...(data?.skills.filter(skill => saved.has(skill.id)) ?? []),
        ...(data?.skills.filter(skill => !saved.has(skill.id)) ?? []),
    ].filter(skill => skill.name.toLowerCase().includes(filter.toLowerCase().trim()))
    const conflict = selected.some(id => !ids.has(id) || data?.skills.find(s => s.id === id)?.different)
    return <Modal title="技能与记忆" busy={busy} close={close}>
        <div className="agent-resources">
            {!data && !error && <p role="status">正在读取本机资料…</p>}
            {data && !agent && <p role="alert">找不到对应成员或对话，请刷新后重试。</p>}
            {data && agent && <>
                <div className="ar-owner"><strong>{owner(data, scope)}</strong><small>{engines[agent.engine]}</small></div>
                {agent.shared && <p>本 Agent 的所有会话、子团队和项目岗位共用这些资料。修改后对后续调用生效。</p>}
                <p>{agent.engine === 'offline' ? '资料保存在本机，离线模拟不会读取。' :
                    '仅在你另行确认后发送给此 Agent。请勿保存密钥或敏感内容。'}</p>
                <div className="ar-tabs" role="group" aria-label="资料类型">
                    <button type="button" aria-pressed={mode === 'skills'} disabled={busy}
                        onClick={() => { reset(); setMode('skills') }}>技能 <span aria-hidden>{selected.length} / 8</span></button>
                    <button type="button" aria-pressed={mode === 'memories'} disabled={busy}
                        onClick={() => { reset(); setMode('memories') }}>记忆 <span aria-hidden>{memories.length}</span></button>
                </div>
                {mode === 'skills' ? <>
                    <label className="ar-search"><Search size={15} aria-hidden />
                        <input type="search" placeholder="搜索技能" aria-label="搜索技能" value={filter}
                            onChange={event => setFilter(event.target.value)} /></label>
                    <div className="ar-list">
                        {!skills.length && <p>{filter ? '未找到匹配的技能。' : '尚未发现可用的本机技能。'}</p>}
                        {skills.map(skill => {
                            const checked = selected.includes(skill.id)
                            const issue = !skill.terminals.length ? '已移除' : skill.different ? '同名内容冲突' : ''
                            return <label key={skill.id}>
                                <input type="checkbox" aria-label={skill.name} checked={checked}
                                    disabled={busy || !checked && (!!issue || selected.length >= 8)}
                                    onChange={() => {
                                        reset()
                                        setSelected(checked ? selected.filter(id => id !== skill.id) : [...selected, skill.id])
                                    }}/>
                                <span>{skill.name}</span>
                                <small>{issue || skill.terminals.join('、')}</small>
                            </label>
                        })}
                    </div>
                    {conflict && <p role="alert">请先解除缺失或冲突的技能绑定。</p>}
                    <div className="ar-actions">
                        <small>仅绑定技能正文。技能与记忆合计最多 32 KiB。</small>
                        <button type="button" className="btn primary" disabled={busy || conflict}
                            onClick={() => void save('setBindings', { role: scope, skills: selected }, '绑定已保存')}>
                            <Check size={14}/>保存绑定</button>
                    </div>
                </> : <>
                    <textarea rows={2} value={draft} placeholder="写下工作约定或偏好…" aria-label="记忆内容" disabled={busy}
                        onChange={event => { reset(); setDraft(event.target.value) }} />
                    <div className="ar-actions">
                        {overLimit ? <p role="alert">已超过 2048 个 UTF-8 字节，请缩短记忆。</p> :
                            <small>{duplicate(draft.trim()) ? '此条记忆已存在。' : '每条不超过 2048 个 UTF-8 字节。'}</small>}
                        <button type="button" className="btn primary" disabled={busy || !draft.trim() || duplicate(draft.trim()) || overLimit}
                            onClick={() => void save('saveMemory', { scope, text: draft.trim() }, '记忆已添加')}>添加记忆</button>
                    </div>
                    {!!others.length && <>
                        <div className="ar-actions">
                            <select aria-label="复制已有记忆" value={source} disabled={busy}
                                onChange={event => { reset(); setSource(event.target.value) }}>
                                <option value="">从其他对话或角色复制已有记忆</option>
                                {others.map(m => <option key={m.id} value={m.id}>
                                    {owner(data, m.scope)} · {m.text.slice(0, 48)}
                                </option>)}
                            </select>
                            <button type="button" className="btn" disabled={busy || !original || duplicate(original.text)}
                                onClick={() => original && void save('saveMemory', { scope, text: original.text }, '已复制为独立记忆')}>
                                <Copy size={14} />复制记忆</button>
                        </div>
                        {original && <p className="ar-preview">{duplicate(original.text) ? '此条记忆已存在。' : original.text}</p>}
                    </>}
                    <div className="ar-list">
                        {!memories.length && <p>暂无记忆。</p>}
                        {memories.map(m => <div key={m.id}>
                            <span>{m.text}</span>
                            <button type="button" title="删除记忆" aria-label="删除记忆" disabled={busy}
                                onClick={() => {
                                    if (window.confirm('删除此条记忆？此操作无法撤销。')) {
                                        void save('deleteMemory', { scope, id: m.id }, '记忆已删除')
                                    }
                                }}><Trash2 size={15}/></button>
                        </div>)}
                    </div>
                </>}
            </>}
            {error && <p role="alert">{error}</p>}
            {notice && <p role="status">{notice}</p>}
        </div>
    </Modal>
}
