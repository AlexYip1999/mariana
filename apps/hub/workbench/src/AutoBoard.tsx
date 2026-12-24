import type { RefObject } from 'react'
import { Activity, ClipboardCheck, FileText, UserRoundCheck } from 'lucide-react'
import type { Project, Task } from './model'
import { statusOf, StepDetails } from './AutoPlan'
import { Subteam } from './Subteam'
import { NativeReceipts } from './NativeDelegation'
import { stepState } from './useProgress'

type Point = { x: number; y: number }
type Vertex = Point & { index: number; inputs: number[] }
const card = 204, gap = 48, pitch = 188, inset = 9
const tones = {
    pending: 'proposed', running: 'working', waiting_review: 'reviewing', succeeded: 'accepted', reported: 'submitted',
    failed: 'blocked', cancelled: 'cancelled', rejected: 'blocked',
}

// Columns are dependency depth, not nominal execution time. Route edges that skip a
// column through a separate top gutter so they cannot run behind intermediate steps.
function diagram(steps: Task['steps']) {
    const nodes: Vertex[] = [{ index: -1, x: 0, y: 0, inputs: [] }]
    const children = steps.map(() => [] as number[])
    const ids = new Map(steps.map((step, i) => [step.id, i]))
    function place(index: number, inputs: number[]) {
        const x = 1 + Math.max(...inputs.map(i => nodes[i + 1].x))
        nodes.push({ x, y: 0, index, inputs })
    }
    steps.forEach((step, i) => {
        const inputs = step.after?.map(id => ids.get(id)!) ?? []
        for (const input of inputs) children[input].push(i)
        place(i, inputs.length ? inputs : [-1])
    })
    place(steps.length, steps.map((_, i) => i).filter(i => !children[i].length))
    const columns = Array.from({ length: nodes.at(-1)!.x + 1 }, (_, i) => nodes.filter(n => n.x === i))
    const rows = Math.max(...columns.map(col => col.length))
    const wires = nodes.flatMap(end => end.inputs.map(i => ({ start: nodes[i + 1], end })))
    const skips = wires.filter(({ start, end }) => end.x > start.x + 1)
    const top = 18 + skips.length * 9
    for (const [col, members] of columns.entries()) {
        for (const [i, node] of members.entries()) {
            node.x = 18 + col * (card + gap)
            node.y = top + (i + (rows - members.length) / 2) * pitch
        }
    }
    const width = 36 + columns.length * (card + gap) - gap
    const height = rows * pitch + top
    const paths = wires.map(wire => {
        const { start, end } = wire
        const x1 = start.x + card - inset, y1 = start.y + 63
        const x2 = end.x + inset, y2 = end.y + 63
        const lane = skips.indexOf(wire)
        const via = 11 + lane * 9
        const elbow = 21 + lane % 5 * 3
        const mid = (x1 + x2) / 2
        const d = lane < 0
            ? ['M', x1, y1, 'C', mid, y1, mid, y2, x2, y2]
            : ['M', x1, y1, 'H', x1 + elbow, 'V', via, 'H', x2 - elbow, 'V', y2, 'H', x2]
        return { start: start.index, end: end.index, d: d.join(' ') }
    })
    return { nodes, paths, width, height, children }
}

function gate(task: Task, review: boolean) {
    const approved = task.events?.some(event => event.type === 'approved')
    if (!review) {
        if (approved) return ['approved', '已批准']
        if (task.stage === 'pending') return ['pending', '待人工处理']
        if (task.stage === 'withdrawn') return ['cancelled', '已撤回']
        return ['cancelled', '未开工']
    }
    if (task.stage === 'waiting_human_review') return ['pending', '待节点审阅']
    if (task.stage === 'verification_error') return ['pending', '待重新校验']
    if (task.stage === 'contract_ready') return ['pending', '待拟下游方案']
    if (task.stage === 'review') return ['pending', '待验收']
    if (task.stage === 'done') return ['approved', '已验收']
    if (task.stage === 'rejected' && task.result && task.nextId) return ['cancelled', '已退回修改']
    if (['failed', 'rejected', 'withdrawn'].includes(task.stage)) return ['cancelled', '已终止']
    return ['waiting', '等待交付']
}

export function AutoBoard({ task, board, zoom, selected, toggle }: {
    task: Task; board: RefObject<HTMLDivElement | null>; zoom: number; selected?: number; toggle: (i: number) => void
}) {
    if (!task.steps.length) return <div className="auto-graph-empty" ref={board}>
        <ClipboardCheck size={22} />
        {task.stage === 'planning' ? '助理拟单后将在这里显示任务流程。'
            : task.stage === 'clarification_required' ? '当前任务等待你补充澄清信息，补充后将重新生成工单流程。'
            : '本次任务未生成工单。'}
    </div>
    const { width, height, nodes, paths, children } = diagram(task.steps)
    return <div className="auto-route" style={{ width, height, zoom }} ref={board}>
        <svg width={width} height={height} aria-hidden>
            {paths.map(({ d, start, end }) => <path key={start + '/' + end} d={d}
                data-human={start === -1 || end === task.steps.length || undefined}
                data-active={selected === start || selected === end || undefined}/>)}
        </svg>
        {nodes.map(({ index, x, y }) => {
            const style = { left: x, top: y, width: card }
            const step = task.steps[index]
            const pressed = selected === index
            if (!step) {
                const review = index !== -1
                const [status, label] = gate(task, review)
                return <div key={index} className="odc-unit auto-gate" style={style}>
                    <button className="odc-node odc-order" data-kind="human" data-gate-status={status}
                        data-state={status === 'approved' ? 'accepted' : status === 'pending' ? 'reviewing' : status}
                        aria-pressed={pressed} onClick={() => toggle(index)}>
                        <span className="odc-node-header">{review
                            ? <><UserRoundCheck />最终验收</> : <><ClipboardCheck />开工审批</>}</span>
                        <strong className="odc-goal">{review ? '核对各岗位交付' : task.text}</strong>
                        <span className="odc-node-status"><i/>{label}</span>
                        <i className="odc-port" data-port={review ? 'in' : 'out'}/>
                    </button>
                </div>
            }
            const output = children[index].map(i => task.steps[i].id).join('、')
            const state = stepState(step)
            return <div className="odc-unit" key={index} style={style} data-folder>
                <button className="odc-node odc-order" data-state={tones[state]}
                    data-running={state === 'running' || undefined}
                    aria-pressed={pressed} onClick={() => toggle(index)}>
                    <span className="odc-node-header"><FileText/><span>{step.name}</span>
                        <small className="odc-delivery-code">{step.id}</small>
                    </span>
                    <strong className="odc-goal">{step.goal}</strong>
                    <span className="odc-node-status">{state === 'running' ? <Activity/> : <i/>}{statusOf(task, step)}</span>
                    <i className="odc-port" data-port="in"/><i className="odc-port" data-port="out"/>
                </button>
                <button className="odc-output" aria-pressed={pressed} onClick={() => toggle(index)}>
                    <span>交付给</span><span className="odc-output-title">{output || '最终验收'}</span>
                </button>
            </div>
        })}
    </div>
}

export function AutoDetail({ task, project, index }: { task: Task; project: Project; index: number }) {
    const step = task.steps[index]
    if (step) return <>
        <strong>{step.id} · {step.name} · {statusOf(task, step)}</strong>
        <p>{step.goal}</p>
        <StepDetails step={step} project={project} />
        <Subteam record={step} />
        <NativeReceipts ids={step.children}/>
    </>
    const review = index !== -1
    return <>
        <strong>{review ? '最终验收' : '开工审批'} · {gate(task, review)[1]}</strong>
        <p className="task-output">{review && task.result ? task.result : task.text}</p>
        {!review && task.feedback && <p>修改要求 · {task.feedback}</p>}
        {review && task.reviewNote && <p>{task.result ? '验收反馈' : '修改意见'} · {task.reviewNote}</p>}
    </>
}
