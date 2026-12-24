import { BadgeCheck } from 'lucide-react'
import { engines, type Capabilities, type Engine } from './model'
import './NativeDelegation.css'

// Use the approved step's snapshot. A roster edit cannot silently change which
// orders the user has authorized to delegate.
export function delegationNotice(targets: { engine: Engine; model?: string }[], models?: Capabilities['nativeModels'], chat = false) {
    if (!targets.length) return ''
    const scope = chat ? '本轮单聊的主 Agent 将委派两名原生子 Agent。'
        : '其中 ' + targets.length + ' 张工单将分别委派两名原生子 Agent。'
    const selected = [...new Set(targets.filter(t => t.model || models?.[t.engine]).map(t =>
        engines[t.engine] + ' 使用 ' + (t.model ?? models?.[t.engine])))]
    return '\n\n' + scope + '同一引擎内的子 Agent 可能收到本次获准发送的上下文、技能和记忆。额外调用会增加模型费用。' +
        (targets.some(t => t.engine === 'codex') ? 'Codex 会在本机保留 CLI 会话记录。' : '') +
        (targets.some(t => t.engine === 'dsh') ? 'DSH 会在本机保留会话和任务板记录。' : '') +
        (selected.length ? '\n' + selected.join('，') + '。' : '') + '\n\n'
}

// Receipts are host metadata. Keep them outside message.text and step.result
// so quoting a message cannot turn the digests into another agent's input.
export function NativeReceipts({ ids }: { ids?: string[] }) {
    if (!Array.isArray(ids) || ids.length !== 2 || ids[0] === ids[1] ||
        !ids.every(id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id))) return null
    return <span className="native-receipts" role="group" aria-label="原生子 Agent 回执">
        <BadgeCheck aria-hidden size={14}/>两名子 Agent 已核实完成
        {ids.map(id => <code key={id} title="子 Agent 标识摘要">{id}</code>)}
    </span>
}
