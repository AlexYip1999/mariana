import type { HiveAgent, HiveLink } from './HiveNetwork'

type Point = { x: number; y: number }
type Vertex = Point & { agent: HiveAgent }

// Every connected component is placed independently. Use degree and a stable
// ID, never job rank, reporting depth or current status, to keep the positions
// still while agents work. Agents without a recorded exchange stand alone.
export function networkLayout(agents: HiveAgent[], links: HiveLink[]) {
    const byId = new Map(agents.map(agent => [agent.id, agent]))
    const neighbors = new Map(agents.map(agent => [agent.id, new Set<string>()]))
    const pairs = new Map<string, HiveLink>()
    // Links arrive newest first. A pair shares a line, labelled in the latest
    // direction. Both directions stay individually accessible in the feed.
    for (const link of links) {
        const { fromId, toId } = link
        if (!byId.has(fromId) || !byId.has(toId) || fromId === toId) continue
        neighbors.get(fromId)!.add(toId)
        neighbors.get(toId)!.add(fromId)
        const key = JSON.stringify([fromId, toId].sort())
        const pair = pairs.get(key)
        if (pair) pair.count += link.count
        else pairs.set(key, { ...link })
    }
    const groups: Vertex[][] = []
    const visited = new Set<string>()
    const ordered = (a: string, b: string) => neighbors.get(b)!.size - neighbors.get(a)!.size || a.localeCompare(b)
    for (const start of [...byId.keys()].sort(ordered)) {
        if (visited.has(start)) continue
        const ids = new Set([start])
        for (const id of ids) {
            visited.add(id)
            for (const next of [...neighbors.get(id)!].sort(ordered)) ids.add(next)
        }
        // A star can use the centre. For a chain or cycle leave the centre
        // empty so a link between peers cannot pass through a third Agent.
        const star = [...ids].every(id => id === start || neighbors.get(id)!.size === 1)
        const n = ids.size - Number(star)
        const rx = Math.max(n === 3 ? 310 : 262, n * 34), ry = Math.max(220, n * 25)
        const group = Array.from(ids, (id, i) => {
            if (star && !i) return { agent: byId.get(id)!, x: 0, y: 0 }
            const slot = i - Number(star)
            const angle = n < 3 ? slot * Math.PI : slot * 2 * Math.PI / n - Math.PI / 2
            const x = Math.round(rx * Math.cos(angle))
            const y = Math.round(ry * Math.sin(angle))
            return { agent: byId.get(id)!, x, y }
        })
        groups.push(group)
    }
    let x = 0, y = 0, row = 0, width = 0
    const points = new Map<string, Vertex>()
    const wrap = Math.max(640, Math.sqrt(agents.length) * 240)
    for (const group of groups) {
        const left = Math.min(...group.map(p => p.x)), top = Math.min(...group.map(p => p.y))
        const w = Math.max(...group.map(p => p.x)) - left + 202
        const h = Math.max(...group.map(p => p.y)) - top + 146
        if (x && x + w > wrap) { x = 0; y += row; row = 0 }
        for (const p of group) points.set(p.agent.id, {
            agent: p.agent, x: x + p.x - left + 101, y: y + p.y - top + 73,
        })
        x += w
        width = Math.max(width, x)
        row = Math.max(row, h)
    }
    const paths = Array.from(pairs, ([key, link]) => {
        const a = points.get(link.fromId)!, b = points.get(link.toId)!
        const dx = b.x - a.x, dy = b.y - a.y
        const t = Math.min(85 / Math.abs(dx), 50 / Math.abs(dy))
        const d = ['M', a.x + dx * t, a.y + dy * t, 'L', b.x - dx * t, b.y - dy * t].join(' ')
        return { key, link, d, x: a.x + dx / 2, y: a.y + dy / 2 }
    })
    return { vertices: [...points.values()], paths, width, height: y + row }
}
