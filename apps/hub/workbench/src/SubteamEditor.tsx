import { CornerDownRight, Network, X } from 'lucide-react'
import { shortAgentId, type AgentProfile, type Engine } from './model'
import { engineLabel } from './Subteam'

type Branch = { agent: AgentProfile; depth: number }
type Tree = { subteam: string[]; engine: Engine }

function preview(id: string, tree: Tree, profiles: Map<string, AgentProfile>) {
    const rows: Branch[] = []
    const seen = new Set([id])
    function visit(children: string[], depth: number): string {
        if (children.length > 4) return '每人最多可选 4 名直属成员'
        for (const key of children) {
            const item = profiles.get(key)
            if (!item?.shared) return '请先保存共享档案'
            if (seen.has(key)) return '同一团队不能重复或循环引用'
            if (depth > 2) return '最多支持两层下级'
            if (rows.length >= 8) return '整个子团队最多 8 名成员'
            if (item.nativeTeam) return '请先关闭此成员的原生协作'
            if ((tree.engine === 'offline') !== (item.engine === 'offline')) return '离线与外部成员不能混用'
            seen.add(key)
            rows.push({ agent: item, depth })
            const issue = visit(item.subteam ?? [], depth + 1)
            if (issue) return issue
        }
        return ''
    }
    const issue = visit(tree.subteam, 1)
    return { rows, issue }
}

// A profile may already be nested in several trees. Validate each affected
// ancestor as well as the edited branch, without restricting reuse elsewhere.
export function teamChoices(selected: string, edit: Tree, profiles: AgentProfile[]) {
    const byId = new Map(profiles.map(p => [p.id, p]))
    const eligible = profiles.filter(p => p.id !== selected && p.shared && !edit.subteam.includes(p.id) &&
        (p.engine === 'offline') === (edit.engine === 'offline'))
    const ancestors = new Set<string>()
    function collectParents(id: string) {
        for (const parent of byId.get(id)?.parents ?? []) {
            if (ancestors.has(parent.id)) continue
            ancestors.add(parent.id)
            collectParents(parent.id)
        }
    }
    collectParents(selected)
    function inspect(tree: Tree) {
        const result = preview(selected, tree, byId)
        const current = byId.get(selected)
        if (!current || result.issue || !ancestors.size) return result
        byId.set(selected, { ...current, subteam: tree.subteam, nativeTeam: false })
        for (const id of ancestors) {
            const root = byId.get(id)
            if (!root) continue
            const issue = preview(id, { engine: root.engine, subteam: root.subteam ?? [] }, byId).issue
            if (issue) {
                result.issue = '上级「' + root.name + '」的团队中' + issue
                break
            }
        }
        byId.set(selected, current)
        return result
    }
    const choices = eligible.map(agent => ({
        agent, issue: inspect({ engine: edit.engine, subteam: [...edit.subteam, agent.id] }).issue,
    }))
    return { ...inspect(edit), choices }
}

type Props = {
    ids: string[]
    team: ReturnType<typeof teamChoices>
    autonomous: boolean
    supportsAutonomy: boolean
    setAutonomous: (enabled: boolean) => void
    update: (ids: string[]) => void
    open: (agent: AgentProfile) => void
}

export function SubteamEditor({ ids, team, update, open, autonomous, supportsAutonomy, setAutonomous }: Props) {
    const full = ids.length >= 4 || team.rows.length >= 8
    return <section className="subteam-editor" aria-label="直属子团队">
        <h3><Network size={15} aria-hidden />子团队
            <span>直属 {ids.length} / 4 · 总计 {team.rows.length} / 8</span>
        </h3>
        {!!ids.length && (supportsAutonomy || autonomous) && <div className="library-delegation subteam-mode">
            <label><input type="checkbox" aria-describedby="autonomy-info" checked={autonomous}
                onChange={e => setAutonomous(e.target.checked)} />自主派工</label>
            <p id="autonomy-info">{!supportsAutonomy ? '当前宿主不支持自主派工，请关闭或升级。'
                : autonomous ? '按目标和直属成员的能力选人，也可自行完成。独立任务并行，有依赖的依次执行。主管可退回一次并复审，额外调用可能增加费用。'
                : '当前按顺序调用全部直属成员。开启后，主管可根据目标和能力选人、拆单和复审。'}</p>
        </div>}
        <p>{ids.length ? '点击成员可编辑模型、职责、能力、技能与记忆。' :
            '从共享档案添加直属成员，可配置自主派工，支持两层下级。'}</p>
        {team.rows.map(({ agent, depth }) => <div className="subteam-edit-row" key={agent.id} data-depth={depth}>
            <CornerDownRight size={14} aria-hidden />
            <button type="button" aria-label={'编辑子 Agent ' + agent.name} onClick={() => open(agent)}>
                <span>{agent.name}{agent.autonomous && ' · 自主派工'}</span><span>{engineLabel(agent)} · {shortAgentId(agent.id)}</span>
                {!!agent.skills.length && <span className="subteam-capabilities" title={agent.skills.join('、')}>
                    {agent.skills.join(' · ')}
                </span>}
            </button>
            {depth === 1 && <button type="button" title="移出子团队" aria-label={'移出 ' + agent.name}
                onClick={() => update(ids.filter(id => id !== agent.id))}><X size={14}/></button>}
        </div>)}
        {team.issue && <p role="alert">{team.issue}。<button type="button" onClick={() => update([])}>清空选择</button></p>}
        {!full && <select value="" disabled={!team.choices.length} aria-label="添加直属成员"
            onChange={event => update([...ids, event.target.value])}>
            <option value="" disabled>{team.choices.length ? '＋ 添加直属成员' : '暂无同类成员，先新建 Agent 或保存共享档案'}</option>
            {team.choices.map(({ agent, issue }) => <option key={agent.id} value={agent.id} disabled={!!issue}>
                {agent.name} · {engineLabel(agent)} · {shortAgentId(agent.id)}
                {agent.skills.length > 0 && ' · ' + agent.skills.join('、')}{issue && '（' + issue + '）'}
            </option>)}
        </select>}
    </section>
}
