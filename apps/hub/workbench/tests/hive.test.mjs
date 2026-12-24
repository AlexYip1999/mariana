import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const { module: { hiveCells, hiveEvents, replayTask } } =
    await runnerImport(fileURLToPath(new URL('../src/HiveGraph.ts', import.meta.url)))
const member = (agentId, depth = 1) => ({ agentId, name: agentId, depth, engine: 'offline' })
const step = (id, after = []) => ({ id, after, name: id, engine: 'offline', status: 'pending' })
const at = '2026-12-19T00:00:00.000Z'
const event = (seq, kind, agentId, fields) => ({ seq, at, kind, agentId, ...fields })

test('hive separates parallel orders, sequential handoffs and repeated profiles', () => {
    const task = { mode: 'auto', stage: 'running', steps: [step('D1'), step('D2'), step('D3', ['D1', 'D2'])] }
    task.steps[0].delegation = task.steps[1].delegation = { members: [member('主管'), member('美术', 2)] }
    task.steps[0].progress = [event(1, 'assigned', '美术', { ordinal: 2, goal: '任务一' })]
    task.steps[1].progress = [event(1, 'started', '美术', { ordinal: 1 })]
    const events = hiveEvents(task)
    assert.deepEqual(events.map(item => item.nodeId), ['1/美术', '0/美术'])
    const cells = hiveCells(task, events)
    const find = id => cells.find(c => c.id === id)
    assert.equal(find('0/').orderIndex, 0)
    assert.equal(find('1/').orderIndex, 1)
    assert.equal(find('1/美术').agentId, '美术')
    assert.equal(find('1/美术').parent, '1/主管')
    assert.equal(find('0/美术').goal, '任务一')
    assert.equal(find('1/美术').goal, undefined)
    assert.equal(find('1/美术').phase, 'running')
    assert.deepEqual(find('2/').after, ['0/', '1/'])
    const manual = hiveCells({ ...task, mode: 'manual' }, events)
    assert.equal(manual.find(cell => cell.id === '1/').after[0], '0/')
    assert.deepEqual(manual.find(cell => cell.id === '2/').after, ['1/'])
})

test('hive replays actual concurrent work, returns and dependent rework without future receipts', () => {
    const record = {
        ...step('D1'), status: 'succeeded', delegated: ['文案', '设计', '校对'],
        delegation: { autonomous: true, members: ['文案', '设计', '校对', '审核'].map(name => member(name)) },
        coordination: { decisions: [{ owner: '', jobs: [
            { agentId: '文案', goal: '修订', after: [], feedback: '改标题', attempts: 2 },
            { agentId: '校对', after: ['文案', '设计'], attempts: 2 },
        ] }] },
        progress: [
            event(1, 'planning', ''), event(2, 'assigned', '文案'), event(3, 'assigned', '设计'),
            event(4, 'assigned', '校对', { after: ['文案', '设计'] }),
            event(5, 'started', '文案'), event(6, 'started', '设计'), event(7, 'reported', '文案'),
            event(8, 'returned', '文案', { feedback: '改标题' }),
            event(9, 'assigned', '文案', { attempt: 2 }), event(10, 'assigned', '校对', { attempt: 2, after: ['文案', '设计'] }),
            event(11, 'started', '文案', { attempt: 2 }), event(12, 'reported', '文案', { attempt: 2 }),
        ],
    }
    const task = { mode: 'manual', stage: 'done', steps: [record] }
    const events = hiveEvents(task)
    const frame = count => hiveCells(task, events.slice(0, count), true)
    assert.deepEqual(frame(6).filter(c => c.phase === 'running').map(c => c.name), ['文案', '设计'])
    assert.doesNotMatch(JSON.stringify(frame(6)), /修订|改标题|模拟完成/)
    assert.equal(frame(8)[1].phase, 'returned')
    assert.equal(frame(11)[1].phase, 'rework')
    assert.equal(frame(11)[1].feedback, '改标题')
    assert.deepEqual(frame(11)[3].after, ['0/文案', '0/设计'])
    assert.equal(frame(11)[3].reworked, true)
    assert.equal(frame(12)[1].phase, 'reported')
    assert.equal(hiveCells(task, events)[1].phase, 'finished')
    assert.equal(hiveCells(task, events)[4].label, '未派工')
    assert.equal(hiveCells(task, [])[3].reworked, true)
})

test('hive keeps native progress unconfirmed until the separate receipt, and marks interrupted work', () => {
    const record = { ...step('D1'), status: 'running', nativeTeam: true,
        progress: [event(1, 'reported', 'native/ab12cd34ef56'), event(2, 'started', 'native/000000000000')] }
    const task = { mode: 'auto', stage: 'running', steps: [record] }
    const cells = () => hiveCells(task, hiveEvents(task))
    assert.equal(cells()[1].phase, 'reported')
    record.status = 'cancelled'
    assert.equal(cells()[2].phase, 'idle')
    record.status = 'succeeded'
    record.children = ['ab12cd34ef56', '000000000000']
    assert.equal(cells()[1].phase, 'finished')
    assert.equal(hiveCells(task, [], true).length, 1)
})

test('replay uses the original plan but isolates the graph and detail pane from later receipts', () => {
    const done = { ...step('D1'), progressId: 'future-stream', children: ['child'], delegated: ['artist'],
        progress: [event(1, 'started', ''), event(2, 'returned', 'artist', { feedback: 'future feedback' })],
        verification: { status: 'passed', verifiedAt: 'future verification' }, artifactRef: 'future ref',
        attemptId: 'future attempt', inputDigest: 'future digest', artifactHash: 'future hash',
        coordination: { decisions: [] }, error: 'future error', result: 'future delivery', status: 'succeeded' }
    const task = { id: 'task', steps: [done, step('D2', ['D1'])], stage: 'done', result: 'future result',
        observations: [{ status: 'future' }], history: [{ status: 'future' }], segment: { id: 'future' },
        reviewNote: 'future review', nextId: 'later', events: [{ type: 'approved' }, { type: 'completed' }] }
    const frame = replayTask(task, hiveEvents(task).slice(0, 1))
    assert.equal(frame.stage, 'running')
    assert.deepEqual(frame.steps.map(s => s.status), ['running', 'pending'])
    assert.deepEqual(frame.steps[1].after, ['D1'])
    assert.deepEqual(frame.events, [{ type: 'approved' }])
    assert.equal(frame.steps[0].progress.length, 1)
    for (const key of ['progressId', 'delegated', 'coordination', 'children', 'result', 'error']) {
        assert.ok(!(key in frame.steps[0]))
    }
    assert.doesNotMatch(JSON.stringify(frame), /future|later/)
    assert.equal(task.steps[0].progress.length, 2)
})
