import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const { module: { teamProgressReader } } =
    await runnerImport(fileURLToPath(new URL('../src/useProgress.ts', import.meta.url)))
const at = '2026-12-20T10:00:00.000Z'
const row = (seq, kind = 'started') => ({ at, seq, kind, agentId: '' })
const entry = (id, steps) => ({ project: { id }, task: { id, steps } })
const step = (progressId, progress) => ({ id: 'D1', name: '美术', progressId, progress, status: 'running' })

test('the global view routes identical seats by progress channel and caches unchanged snapshots', () => {
    const active = new Map()
    const first = entry('release', [step('a'), step('b')])
    const second = entry('playback', [step('c')])
    const archive = entry('closed', [step(undefined, [row(1)])])
    const entries = [first, second, archive]
    const read = teamProgressReader(entries, id => active.get(id))
    assert.equal(read(), entries)
    active.set('b', [row(1)])
    active.set('unrelated', [row(1)])
    const next = read()
    assert.equal(read(), next)
    assert.notEqual(next, entries)
    assert.equal(next[0].project, first.project)
    assert.equal(next[0].task.steps[0], first.task.steps[0])
    assert.equal(next[0].task.steps[1].progress, active.get('b'))
    assert.equal(first.task.steps[1].progress, undefined)
    assert.equal(next[1], second)
    assert.equal(next[2], archive)
    active.set('c', [row(1), row(2, 'reported')])
    const latest = read()
    assert.equal(latest[0], next[0])
    assert.equal(latest[1].task.steps[0].progress, active.get('c'))
    assert.equal(latest[1].task.steps[0].status, 'running', 'a report cannot verify delivery')
    active.set('c', [row(1)])
    assert.equal(read(), latest)
})

test('the global view rejects damaged polls and never replaces a newer poll with an older frame', () => {
    const good = [row(1), row(2, 'reported')]
    const bad = [row(1), row(3, 'reported')]
    const entries = [entry('a', [step('a', good)]), entry('b', [step('b', bad)])]
    const active = new Map([['a', [row(1)]]])
    const read = teamProgressReader(entries, id => active.get(id))
    const initial = read()
    assert.equal(initial[0], entries[0])
    assert.equal(initial[1].task.steps[0].progress, undefined)
    assert.equal(read(), initial)
    active.set('b', [row(1)])
    assert.equal(read()[1].task.steps[0].progress, active.get('b'))
    assert.equal(read()[0].task.steps[0].progress, good)
    assert.equal(entries[1].task.steps[0].progress, bad)
})
