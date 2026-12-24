import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from '../server.mjs';

async function fixture(t) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'Mariana Hub HTTP 离线 ')));
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const skill = path.join(home, '.codex', 'skills', 'proof');
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, 'SKILL.md'), 'DO_NOT_EXPOSE_SKILL');
    let instance;
    t.after(async () => {
        await instance?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    async function open() {
        await instance?.close();
        instance = await startHub({ home, dataDir, port: 0 });
        const { url } = instance;
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
        const index = await fetch(url);
        assert.equal(index.status, 200);
        const html = await index.text();
        const token = html.match(/<meta name="hub-token" content="([a-f0-9]+)">/)?.[1];
        assert.ok(token);

        async function api(input, rejected = false, headers = {}) {
            const response = await fetch(url + '/api', {
                method: 'POST',
                headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token, ...headers },
                body: JSON.stringify(input),
                signal: AbortSignal.timeout(10000),
            });
            const text = await response.text();
            assert.doesNotMatch(text, /DO_NOT_EXPOSE|SKILL\.md/);
            assert.ok(!text.includes(JSON.stringify(root).slice(1, -1)));
            const result = JSON.parse(text);
            assert.equal(response.ok, !rejected, text);
            assert.equal(result.ok, !rejected);
            if (rejected) assert.equal(typeof result.error, 'string');
            return result.data;
        }
        return { api, token, url };
    }
    return { open, dataDir };
}

async function settled(api, id) {
    const deadline = Date.now() + 5000;
    do {
        const state = await api({ op: 'status', id });
        if (state.idle) return state;
        await delay(10);
    } while (Date.now() < deadline);
    assert.fail('Native team did not settle');
}

test('authenticated push covers chat and manual orders, retains history and closes cleanly on restart',
    { timeout: 15000 }, async t => {
        const { open } = await fixture(t);
        const { api, token, url } = await open();
        const stream = (extra, op = 'progress') => fetch(url + '/progress', {
            method: 'POST', headers: { origin: url, 'x-hub-token': token, 'content-type': 'application/json', ...extra },
            body: JSON.stringify({ op }), signal: AbortSignal.timeout(10000),
        });
        assert.equal((await fetch(url + '/progress')).status, 404);
        assert.equal((await stream({ origin: 'https://other.invalid' })).status, 403);
        assert.equal((await stream({ 'x-hub-token': 'wrong' })).status, 403);
        assert.equal((await stream({ 'content-type': 'text/plain' })).status, 403);
        assert.equal((await stream({}, 'chat.send')).status, 400);
        const response = await stream();
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let tail = '';
        async function readRun() {
            let latest;
            for (;;) {
                while (!tail.includes('\n')) {
                    const { value, done } = await reader.read();
                    assert.equal(done, false);
                    tail += value;
                }
                const end = tail.indexOf('\n');
                const line = tail.slice(0, end);
                tail = tail.slice(end + 1);
                if (!line.trim()) continue;
                const frame = JSON.parse(line);
                assert.doesNotMatch(line, /PRIVATE|simulated:|reports|instructions/);
                if (latest) {
                    assert.equal(frame.progressId, latest.progressId);
                    assert.deepEqual(frame.progress.slice(0, latest.progress.length), latest.progress);
                }
                latest = frame;
                const event = frame.progress.at(-1);
                assert.equal(event.seq, frame.progress.length);
                if (event.kind === 'synthesizing' && !event.agentId) return frame;
            }
        }
        const member = async (name, extra) => (await api({
            op: 'agent.create', name, instructions: 'PRIVATE', ...extra,
        })).agentId;
        const writer = await member('撰稿人', { skills: ['文案'] });
        const tester = await member('测试员', { skills: ['测试'] });
        const agentId = await member('主管', { subteam: [writer, tester], autonomous: true });
        const { chatId, chats, capabilities } = await api({ op: 'chat.create', agentId });
        assert.equal(capabilities.progress, true);
        const text = '文案，然后测试，退回文案重做';
        await api({ op: 'chat.send', id: chatId, text, agentRevision: chats[0].agentRevision });
        const first = await readRun();
        assert.equal(first.progress.find(e => e.kind === 'returned').agentId, writer);
        assert.deepEqual(first.progress.filter(e => e.kind === 'started').map(e => e.agentId), [writer, tester, writer, tester]);
        let reply;
        do {
            reply = (await api({ op: 'chat.list' })).chats[0].messages.at(-1);
        } while (reply.status === 'running');
        assert.equal(reply.status, 'done');
        assert.equal(reply.progressId, undefined);
        assert.deepEqual(reply.progress, first.progress);

        const { projectId, groupId } = await api({ op: 'project.create', name: '接力', assistant: { name: '助理' } });
        const { memberId } = await api({ op: 'project.add', projectId, groupId, agentId });
        const plan = (await api({ op: 'project.propose', projectId, groupId, text, memberIds: [memberId] })).projects[0].tasks[0];
        await api({ op: 'project.approve', projectId, taskId: plan.id, revision: plan.revision });
        const second = await readRun();
        assert.notEqual(second.progressId, first.progressId);
        let task;
        do {
            task = (await api({ op: 'project.list' })).projects[0].tasks[0];
        } while (task.stage === 'running');
        assert.equal(task.stage, 'done');
        assert.deepEqual(task.steps[0].progress, second.progress);
        const reopened = await open();
        assert.equal((await reader.read()).done, true);
        assert.deepEqual((await reopened.api({ op: 'chat.list' })).chats[0].messages.at(-1).progress, first.progress);
        assert.deepEqual((await reopened.api({ op: 'project.list' })).projects[0].tasks[0].steps[0].progress, second.progress);
    });

test('the loopback Hub requires a matching origin, token, JSON and an allowed operation', async t => {
    const { open } = await fixture(t);
    const { api } = await open();
    const start = { op: 'start', id: 'studio' };
    await api(start, true, { origin: 'https://other.invalid' });
    await api(start, true, { 'x-hub-token': 'incorrect' });
    await api(start, true, { 'content-type': 'text/plain' });
    await api({ op: 'unsupported' }, true);
    const index = await api({ op: 'index' });
    assert.deepEqual(index.active, []);
    assert.deepEqual(index.teams.map(team => team.id).sort(), ['review', 'studio']);
    assert.equal(index.skills[0].id, 'proof');
    assert.ok(index.teams.every(team => team.steps.every(step =>
        step.members.every(member => member.engine === 'offline'))));
});

test('HTTP events move native tasks through waiting, cancellation, execution and delivery', async t => {
    const { open } = await fixture(t);
    const { api } = await open();
    const id = 'review';
    const dispatch = { op: 'dispatch', id, task: 'doc-1', method: 'proof', text: '校对第一段\n第二段' };
    await api(dispatch, true);
    const started = await api({ op: 'start', id });
    assert.deepEqual(started.tasks, []);
    await api({ op: 'start', id }, true);
    assert.ok(started.session)
    const waiting = await api({ ...dispatch, session: started.session });
    assert.equal(waiting.tasks[0].stage, 'waiting');
    assert.deepEqual(waiting.tasks[0].history, []);
    assert.equal((await api(dispatch)).tasks.length, 1);
    await api({ ...dispatch, text: 'conflicting revision' }, true);
    await api({ ...dispatch, task: 'doc-2' });
    await api({ op: 'cancel', id, task: 'doc-2' });
    const event = { op: 'method', id, member: 'qa', method: 'proof', available: true };
    await api({ ...event, member: 'unassigned' }, true);
    const unrelated = await api({ ...event, method: 'other' });
    assert.equal(unrelated.tasks[0].stage, 'waiting');
    await api(event);
    await api(event);
    const state = await settled(api, id);
    assert.ok(state.methods.qa.includes('proof'));
    const done = state.tasks.find(task => task.id === 'doc-1');
    assert.equal(done.stage, 'done');
    const retried = await api({ ...dispatch, session: started.session });
    assert.equal(retried.tasks.filter(t => t.id === dispatch.task).length, 1);
    assert.equal(retried.tasks.find(t => t.id === dispatch.task).stage, 'done');
    assert.equal(done.result, 'simulated:' + dispatch.text);
    assert.deepEqual(done.history.map(entry => [entry.target, entry.status]),
        [['qa', 'succeeded'], ['reviewer', 'succeeded']]);
    const cancelled = state.tasks.find(task => task.id === 'doc-2');
    assert.equal(cancelled.stage, 'withdrawn');
    assert.deepEqual(cancelled.history, []);
    await api({ op: 'cancel', id, task: 'doc-1' }, true);
    const revoked = await api({ ...event, available: false });
    assert.ok(!revoked.methods.qa.includes('proof'));
    await api({ op: 'stop', id });
    await api({ op: 'status', id }, true);
    assert.deepEqual((await api({ op: 'index' })).active, []);
    assert.equal(await api({ op:'status', id, observe:true }), null);
    const next = await api({op:'start', id});
    assert.notEqual(next.session, started.session);
    await api({...dispatch, session:started.session}, true);
    assert.deepEqual((await api({op:'status', id})).tasks, []);
});

test('public team definitions and scoped resources survive restart, active sessions and secrets do not', async t => {
    const { open, dataDir } = await fixture(t);
    const first = await open();
    const id = 'writing';
    const role = 'writing/writer';
    const definition = { id, name: '中文编辑组', steps: [
        { name: 'draft', role: 'writer', action: 'draft', decision: 'approved', members: [
            { id: 'author', label: '编辑', engine: 'offline',
                instructions: 'DO_NOT_EXPOSE_INSTRUCTIONS', context: 'DO_NOT_EXPOSE_CONTEXT' },
        ] },
    ] };
    const save = { op: 'save', definition };
    await first.api({ op: 'setBindings', role, skills: ['proof'] }, true);
    const plan = await first.api(save);
    assert.deepEqual(plan.steps[0].members, [{ id: 'author', label: '编辑', engine: 'offline' }]);
    await first.api(save, true);
    await first.api({ op: 'saveMemory', scope: 'writing/qa', text: 'wrong team' }, true);
    await first.api({ op: 'saveMemory', scope: '../writer', text: 'invalid scope' }, true);
    await first.api({ op: 'setBindings', role, skills: ['unknown'] }, true);
    await first.api({ op: 'saveMemory', scope: role, text: '按段落校对' });
    await first.api({ op: 'setBindings', role, skills: ['proof'] });
    await first.api({ op: 'start', id, includeContext: true });
    const live = await first.api({ op: 'index' });
    assert.deepEqual(live.active, [{ id, includeContext: false }]);
    await first.api({ op: 'dispatch', id, task: 'doc', method: '', text: '草稿' });
    assert.equal((await settled(first.api, id)).tasks[0].result, 'simulated:草稿');
    const stored = await readFile(path.join(dataDir, 'teams.json'), 'utf8');
    assert.doesNotMatch(stored, /DO_NOT_EXPOSE|instructions|context|按段落校对|草稿/);

    const second = await open();
    await second.api({ op: 'index' }, true, { 'x-hub-token': first.token });
    const restored = await second.api({ op: 'index' });
    assert.deepEqual(restored.active, []);
    assert.deepEqual(restored.teams.find(team => team.id === id), plan);
    assert.deepEqual(restored.bindings, { [role]: ['proof'] });
    assert.deepEqual(restored.memories.map(m => [m.scope, m.text]), [[role, '按段落校对']]);
    assert.deepEqual((await second.api({ op: 'start', id })).tasks, []);
    await second.api({ op: 'deleteMemory', id: restored.memories[0].id });
    assert.deepEqual((await second.api({ op: 'index' })).memories, []);
});

test('custom teams can be removed only after stopping and clearing scoped resources', async t => {
    const { open } = await fixture(t);
    const { api } = await open();
    const { teams, capabilities } = await api({ op: 'index' });
    const id = 'custom';
    await api({ op: 'remove', id: 'review' }, true);
    await api({ op: 'save', definition: { ...teams[1], id } });
    await api({ op: 'start', id });
    await api({ op: 'remove', id }, true);
    await api({ op: 'stop', id });
    await api({ op: 'setBindings', role: id + '/qa', skills: ['proof'] });
    await api({ op: 'remove', id }, true);
    await api({ op: 'setBindings', role: id + '/qa', skills: [] });
    await api({ op: 'remove', id });
    const mixed = { ...teams[1], id: 'external' };
    mixed.steps[0].members[0].engine = 'codex';
    await api({ op: 'save', definition: mixed });
    const other = await open();
    assert.deepEqual((await other.api({ op: 'index' })).teams.map(team => team.id), ['studio', 'review', 'external']);
    if (!capabilities.acp) await other.api({ op: 'start', id: 'external', confirm: true }, true);
});
