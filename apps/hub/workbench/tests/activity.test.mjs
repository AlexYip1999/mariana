import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const { module: { activityRows } } = await runnerImport(fileURLToPath(new URL('../src/activity.ts', import.meta.url)))
const at = '2026-12-17T00:00:00.000Z'
const event = (seq, kind, agentId, fields) => ({ seq, at, kind, agentId, ...fields })

test('concurrent orders follow Hub receipt order and resolve nested reporting lines from each roster', () => {
    const orders = ['甲组', '乙组'].map((supervisor, i) => ({
        supervisor, order: 'D' + (i + 1),
        record: {
            delegation: { members: [
                { agentId: 'lead', name: supervisor + '主管', depth: 1 },
                { agentId: 'writer', name: '文案', depth: 2 },
                { agentId: 'reviewer', name: '审阅', depth: 1 },
            ] },
            progress: [
                event(1, 'assigned', 'writer', { ordinal: 2 - i }),
                event(2, 'reported', 'writer', { ordinal: 3 + i, report: '不公开的报告' }),
                event(3, 'assigned', 'reviewer', { ordinal: 5 + i }),
            ],
        },
    }))
    const rows = activityRows(orders)
    assert.deepEqual(rows.map(r => [r.order, r.from, r.to]), [
        ['D2', '乙组主管', '文案'], ['D1', '甲组主管', '文案'], ['D1', '文案', '甲组主管'],
        ['D2', '文案', '乙组主管'], ['D1', '甲组', '审阅'], ['D2', '乙组', '审阅'],
    ])
    assert.equal(new Set(rows.map(r => r.key)).size, rows.length)
    assert.doesNotMatch(JSON.stringify(rows), /不公开的报告/)
})

test('replay distinguishes the returned job from transitive rework and retains the last review feedback', () => {
    const members = ['文案', '配图', '校对', '排版'].map(name => ({ agentId: name, name, depth: 1 }))
    const progress = [
        event(1, 'returned', '文案', { attempt: 1, feedback: '补充发布日期' }),
        event(2, 'assigned', '文案', { attempt: 2, goal: '公告' }),
        event(3, 'assigned', '校对', { attempt: 2, after: ['文案', '配图'] }),
        event(4, 'assigned', '排版', { attempt: 2, after: ['校对'] }),
        event(5, 'returned', '文案', { attempt: 2, feedback: '日期不正确' }),
    ]
    const rows = activityRows([{ supervisor: '主管', record: { delegation: { members }, progress } }])
    assert.deepEqual(rows.map(r => [r.from, r.to, r.label, r.detail]), [
        ['主管', '文案', '退回重做', '补充发布日期'],
        ['主管', '文案', '重新派工', '公告'],
        ['主管', '校对', '随前置重做', '等待修订 · 文案'],
        ['主管', '排版', '随前置重做', '等待修订 · 校对'],
        ['主管', '文案', '复审未通过', '日期不正确'],
    ])
})

test('legacy timestamps keep tied rows stable and native feedback never implies a completion', () => {
    const child = 'native/ab12cd34ef56'
    const rows = activityRows([
        { supervisor: '甲', record: { nativeTeam: true, progress: [
            event(1, 'assigned', child), event(2, 'reported', child),
        ] } },
        { supervisor: '乙', record: { goal: '核对日期', progress: [
            event(1, 'started', '', { at: '2026-12-16T23:59:59.999Z' }), event(2, 'reported', ''),
        ] } },
        { supervisor: '丙', record: {} },
    ])
    const name = '原生子 Agent · ab12cd34ef56'
    assert.deepEqual(rows.map(r => [r.from, r.to, r.label]), [
        ['乙', undefined, '开始执行'], ['甲', name, '已派工'], [name, '甲', '已提交反馈'], ['乙', undefined, '已提交反馈'],
    ])
    assert.equal(rows[0].detail, '核对日期')
})
