import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const { module: { hiveNetwork } } =
    await runnerImport(fileURLToPath(new URL('../src/HiveNetwork.ts', import.meta.url)))
const { module: { networkLayout } } =
    await runnerImport(fileURLToPath(new URL('../src/NetworkLayout.ts', import.meta.url)))
const at = '2026-12-22T10:00:00.000Z'
const later = '2026-12-22T10:01:00.000Z'
const event = (seq, kind, agentId = '', fields) => ({ seq, at, kind, agentId, ...fields })
const member = (agentId, name = agentId, depth = 1) => ({ agentId, name, depth, engine: 'offline' })
const step = (memberId, fields) => ({ memberId, name: memberId, engine: 'offline', status: 'running', ...fields })
const entry = (project, id, steps, fields) => ({
    project: { members: [], ...project },
    task: { id, stage: 'running', createdAt: at, steps, text: id, ...fields },
})

test('only actual participants enter the network, without inferred messages or superseded versions', () => {
    const project = { id: 'p' }
    const orders = [
        step('first', { id: 'D1', status: 'succeeded', delegated: ['writer'],
            delegation: { members: [member('writer'), member('unused')] } }),
        step('second', { id: 'D2', after: ['D1'] }),
        step('wait', { id: 'D3', status: 'pending', after: ['D2'] }),
    ]
    const network = hiveNetwork([
        entry(project, 'before', [step('old')], { nextId: 'current' }),
        entry(project, 'proposed', [step('choice', { status: 'pending' })], { stage: 'pending' }),
        entry(project, 'cancelled', [step('never', { status: 'cancelled' })], { stage: 'withdrawn' }),
        entry(project, 'current', orders, { mode: 'auto', parentId: 'before' }),
    ])
    assert.deepEqual(network.agents.map(a => a.id), ['member/p/second', 'member/p/first', 'writer'])
    assert.equal(network.agents[2].phase, 'finished')
    assert.deepEqual(network.links, [])
    assert.deepEqual(network.events, [])
    assert.deepEqual(hiveNetwork([]), { agents: [], events: [], links: [] })
})

test('cross-project roles merge only by identity and active work wins over a newer receipt', () => {
    const a = entry({ id: 'p1', members: [{ id: 'seat', agentId: 'shared' }] }, 'a', [
        step('seat', { name: '文案', progress: [event(1, 'started')] }),
        step('other', { name: '文案' }),
    ])
    const b = entry({ id: 'p2' }, 'b', [
        step('other', { name: '文案', status: 'succeeded', delegated: ['shared'],
            delegation: { members: [member('shared', '编辑')] },
            progress: [event(1, 'assigned', 'shared', { at: later }), event(2, 'reported', 'shared', { at: later })] }),
    ], { stage: 'done' })
    const before = structuredClone([a, b])
    const { agents, links, events } = hiveNetwork([b, a])
    assert.deepEqual(agents.map(a => a.id).sort(), ['member/p1/other', 'member/p2/other', 'shared'])
    const shared = agents.find(agent => agent.id === 'shared')
    assert.equal(shared.phase, 'running')
    assert.equal(shared.name, '文案')
    assert.deepEqual(shared.roles.map(r => [r.entry.task.id, r.cell.name, r.cell.phase]),
        [['a', '文案', 'running'], ['b', '编辑', 'finished']])
    assert.deepEqual(links.map(l => [l.fromId, l.toId]), [['shared', 'member/p2/other'], ['member/p2/other', 'shared']])
    assert.deepEqual(events.map(e => e.entry.task.id), ['b', 'b', 'a'])
    assert.equal(new Set(events.map(e => e.key)).size, events.length)
    assert.deepEqual([a, b], before)
})

test('nested dispatch, feedback and returns use the actual direction, never prerequisite edges', () => {
    const nested = step('head', {
        delegation: { members: [member('editor'), member('author', '文案', 2), member('test', '质检', 2)] },
        progress: [
            event(1, 'planning'), event(2, 'assigned', 'editor'), event(3, 'planning', 'editor'),
            event(4, 'assigned', 'author'), event(5, 'assigned', 'test', { after: ['author'] }),
            event(6, 'started', 'author'), event(7, 'reported', 'author'),
            event(8, 'returned', 'author', { feedback: '补充说明' }),
            event(9, 'assigned', 'author', { attempt: 2 }), event(10, 'started', 'author', { attempt: 2 }),
        ],
    })
    const { agents, links, events } = hiveNetwork([entry({ id: 'p' }, 'job', [nested])])
    assert.equal(agents[0].id, 'author')
    assert.equal(agents[0].phase, 'rework')
    assert.equal(agents[0].roles[0].cell.feedback, '补充说明')
    assert.deepEqual(events.slice(0, 4).map(e => [e.fromId, e.toId, e.label]), [
        ['author', undefined, '开始重做'], ['editor', 'author', '重新派工'],
        ['editor', 'author', '退回重做'], ['author', 'editor', '已提交反馈'],
    ])
    assert.deepEqual(links.map(l => [l.fromId, l.toId, l.count, l.last.event.seq]), [
        ['editor', 'author', 3, 9], ['author', 'editor', 1, 7],
        ['editor', 'test', 1, 5], ['member/p/head', 'editor', 1, 2],
    ])
})

test('one delegate can work in two orders without mixing or duplicating their assignments', () => {
    const worker = 'agent/writer/profile'
    const order = (id, status, goal) => step('lead', {
        status, delegation: { members: [member(worker)] },
        progress: [event(1, 'assigned', worker, { goal }), event(2, 'started', worker)],
        id,
    })
    const a = entry({ id: 'p' }, 'one', [order('D1', 'running', '写正文')])
    const b = entry({ id: 'p' }, 'two', [order('D1', 'running', '写标题')])
    const both = hiveNetwork([a, b])
    const writer = both.agents.find(a => a.id === worker)
    assert.deepEqual(writer.roles.map(r => [r.entry.task.id, r.cell.goal]), [['one', '写正文'], ['two', '写标题']])
    assert.deepEqual(both.links.map(l => [l.fromId, l.toId, l.count]), [['member/p/lead', worker, 2]])
    a.task.stage = 'withdrawn'
    a.task.steps[0].status = 'cancelled'
    const refreshed = hiveNetwork([a, b]).agents.find(a => a.id === worker)
    assert.deepEqual(refreshed.roles.map(r => [r.entry.task.id, r.cell.phase]), [['two', 'running'], ['one', 'idle']])
    assert.equal(refreshed.phase, 'running')
    assert.equal(hiveNetwork([b]).links[0].count, 1)
})

test('identical native handles stay scoped to one order, with separate evidence of completion', () => {
    const child = 'ab12cd34ef56'
    const native = { nativeTeam: true, progress: [event(1, 'assigned', 'native/' + child), event(2, 'reported', 'native/' + child)] }
    const { agents, links } = hiveNetwork([entry({ id: 'p' }, 'job', [
        step('first', { ...native, status: 'succeeded', children: [child] }),
        step('second', native),
    ])])
    const children = agents.filter(a => a.roles[0].cell.agentId)
    assert.equal(children.length, 2)
    assert.deepEqual(children.map(a => a.phase).sort(), ['finished', 'reported'])
    assert.equal(links.length, 4)
    assert.ok(children.every(a => a.roles.length === 1))
})

test('a partial report proves a real exchange but does not imply completion or upstream dispatch', () => {
    const { agents, links } = hiveNetwork([entry({ id: 'p' }, 'job', [step('head', {
        delegation: { members: [member('editor'), member('author', '文案', 2)] },
        progress: [event(1, 'reported', 'author')],
    })])])
    const recipient = agents.find(a => a.id === 'editor')
    assert.doesNotMatch(recipient.label, /候选|未派工|已完成/)
    assert.equal(recipient.roles[0].cell.observed, true)
    assert.deepEqual(links.map(link => [link.fromId, link.toId]), [['author', 'editor']])
})

test('the network map combines each pair in its latest direction without overwriting the feed', () => {
    const { agents, links } = hiveNetwork([entry({ id: 'p' }, 'job', [step('head', {
        delegation: { members: [member('author')] },
        progress: [event(1, 'assigned', 'author'), event(2, 'reported', 'author')],
    }), step('standalone')])])
    const { vertices, paths } = networkLayout(agents, links)
    assert.equal(vertices.length, 3)
    assert.equal(paths.length, 1)
    const { link } = paths[0]
    assert.deepEqual([link.fromId, link.toId, link.count, link.last.kind], ['author', 'member/p/head', 2, 'reported'])
    assert.deepEqual(links.map(l => l.count), [1, 1])
})

test('activity in a cycle does not draw a peer exchange through a third agent', () => {
    const agents = ['a', 'b', 'c'].map(id => ({ id }))
    const links = agents.map(({ id }, i) => ({ fromId: id, toId: agents[(i + 1) % 3].id, count: 1 }))
    const { vertices, paths } = networkLayout(agents, links)
    assert.equal(paths.length, 3)
    for (const path of paths) {
        assert.ok(vertices.every(p => Math.abs(p.x - path.x) > 80 || Math.abs(p.y - path.y) > 50))
    }
    assert.deepEqual(networkLayout([...agents].reverse(), links).vertices, vertices)
})

test('global events merge by time, respecting run-local ordinals through ties and clock rollback', () => {
    const project = { id: 'p' }
    const { events } = hiveNetwork([
        entry(project, 'a', [
            step('x', { progress: [event(1, 'started', '', { at: later, ordinal: 2 }),
                event(2, 'reported', '', { ordinal: 3 })] }),
            step('y', { progress: [event(1, 'started', '', { at: later, ordinal: 1 })] }),
        ]),
        entry(project, 'b', [step('z', { progress: [event(1, 'started', '', { ordinal: 1 })] })]),
    ])
    assert.deepEqual(events.map(e => [e.entry.task.id, e.event.ordinal]), [['a', 3], ['a', 2], ['a', 1], ['b', 1]])
    assert.equal(events[0].at, at)
})
