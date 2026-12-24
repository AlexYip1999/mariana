import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { engineError } from '../native.mjs';
import { createService } from '../service.mjs';
import { createProgress, restoreProgress } from '../progress.mjs';

const children = ['0123456789ab', 'ba9876543210'];
const agent = { op: 'agent.create', name: '审稿', engine: 'codex', nativeTeam: true };
const consent = { confirm: true, confirmNativeTeam: true };

test('native activity accepts only two observed child digests and cannot create a verified receipt', () => {
    let receive;
    const observe = createProgress({ onProgress(fn) { receive = fn; } },
        { progress: true, nativeProgress: true, orderProgress: true });
    const updates = [];
    const stop = observe.subscribe(frame => updates.push(frame));
    const row = { memberId: 'engine', nativeTeam: true, status: 'running' };
    observe.begin('chat-test', 'turn', [row]);
    const send = (kind, agentId = '') => receive({ id: 'chat-test', command: 'turn/1/answer', target: 'engine',
        event: { kind, agentId, report: 'PRIVATE', goal: 'PRIVATE', feedback: 'PRIVATE' } });
    const [a, b] = children.map(id => 'native/' + id);
    send('started');
    send('reported', a);
    send('started', 'untrusted');
    send('started', a);
    send('started', a);
    send('started', b);
    send('started', 'native/111111111111');
    send('reported', b);
    send('reported', b);
    send('returned', a);
    assert.equal(row.children, undefined);
    assert.deepEqual(updates.at(-1).progress.map(e => e.kind), ['started', 'assigned', 'started', 'assigned', 'started', 'reported']);
    send('reported', a);
    send('reported');
    assert.doesNotMatch(JSON.stringify(updates), /PRIVATE|untrusted|111111111111/);
    assert.equal(updates.at(-1).progress.length, 8);
    row.status = 'done';
    row.children = children;
    observe.capture('chat-test', [row]);
    observe.end('chat-test');
    stop();
    const saved = structuredClone(row);
    restoreProgress(saved);
    assert.deepEqual(saved, row);
    saved.children[0] = '999999999999';
    restoreProgress(saved);
    assert.equal(saved.progress, undefined);
    assert.deepEqual(saved.children, ['999999999999', children[1]]);
});

test('ordinary order progress cannot introduce a child or turn rejected evidence into acceptance', () => {
    let receive;
    const observe = createProgress({ onProgress(fn) { receive = fn; } }, { progress: true, orderProgress: true });
    const row = { memberId: 'qa', id: 'D1', status: 'running' };
    observe.begin('batch-test', 'run', [row]);
    const send = (kind, agentId = '') => receive({ id: 'batch-test', command: 'D1', target: 'qa', event: { kind, agentId } });
    send('started');
    send('started', 'native/' + children[0]);
    send('accepted');
    send('reported');
    assert.deepEqual(observe.view('batch-test', [row])[0].progress.map(e => e.kind), ['started', 'reported']);
    assert.equal(row.status, 'running');
    row.status = 'rejected';
    observe.capture('batch-test', [row]);
    assert.deepEqual(row.progress.map(e => e.kind), ['started', 'reported', 'rejected']);
    const restored = structuredClone(row);
    restoreProgress(restored);
    assert.deepEqual(restored, row);
});

// Keep the host's receipt separate from the model's (possibly forged) text.
async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-native-team-')));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
    const calls = [];
    const last = op => calls.findLast(request => request.op === op);
    const recipient = () => last('start').definition.steps[0].members[0];
    const reply = { result: 'OK', nativeTeam: { children } };
    const receipt = target => target.nativeTeam ? { nativeTeam: reply.nativeTeam } : {};
    const open = (capabilities = { acp: true, nativeTeam: true }) => createService({
        home, dataDir: path.join(home, 'hub'),
        host: { async call(request) {
            calls.push(structuredClone(request));
            const { op, definition, task, steps } = request;
            if (op === 'capabilities') return capabilities;
            if (op === 'plan') return definition;
            if (op === 'cancel' || (reply.pending && ['dispatch', 'status'].includes(op))) {
                const stage = op === 'cancel' ? 'withdrawn' : 'running';
                return { tasks: [{ id: task, stage, history: [], result: '' }] };
            }
            if (op === 'dispatch' || op === 'status') {
                const member = recipient();
                const history = [{ id: task + '/1', target: member.id, status: 'succeeded', ...receipt(member) }];
                return { tasks: [{ id: task, stage: 'done', step: 0, history, result: reply.result }] };
            }
            if (op === 'batch.start') return {
                stage: 'done', events: steps.map(({ id }) => ({ id, status: 'succeeded' })),
                steps: steps.map(step => ({ id: step.id, status: 'succeeded', result: reply.result, ...receipt(step) })),
            };
            assert.ok(['start', 'stop', 'batch.stop'].includes(op), 'Unexpected host operation ' + op);
        } },
    });
    return { api: await open(), open, calls, last, recipient, reply, file: path.join(home, 'hub', 'projects.json') };
}

test('native mode requires a supported host and live profile, and cannot be enabled by an ordinary workflow', async t => {
    const { api, open, calls, recipient } = await workspace(t);
    await assert.rejects(api({ ...agent, engine: 'offline' }));
    await assert.rejects(api({ ...agent, nativeTeam: 'true' }));
    const definition = structuredClone((await api({ op: 'index' })).teams[0]);
    definition.id = 'custom';
    definition.steps[0].members[0].nativeTeam = true;
    await assert.rejects(api({ op: 'save', definition }), /顺序流程/);

    const { agentId, profiles } = await api(agent);
    assert.equal(profiles[0].nativeTeam, true);
    const { chatId: id } = await api({ op: 'chat.create', agentId });
    const old = await open({ acp: true });
    const configure = { op: 'agent.configure', id: agentId };
    const send = { op: 'chat.send', id, text: '校对' };
    const before = calls.length;
    await assert.rejects(old(agent), /宿主/);
    await assert.rejects(old({ ...configure, nativeTeam: true }), /宿主/);
    await assert.rejects(old({ ...send, ...consent }), /宿主/);
    assert.equal(calls.length, before);
    const disabled = await old({ ...configure, nativeTeam: false });
    assert.notEqual(disabled.profiles[0].revision, profiles[0].revision);
    const { chats } = await old({ ...send, confirm: true, nativeTeam: true });
    assert.equal(recipient().nativeTeam, undefined);
    assert.equal(chats[0].messages.at(-1).status, 'done');
    assert.equal(chats[0].messages.at(-1).children, undefined);
});

test('removing another chat keeps the resolved Agent and stale native consent cannot downgrade a send', async t => {
    const { api, calls } = await workspace(t);
    const { agentId } = await api({ ...agent, instructions: '复核' });
    const { chatId: id } = await api({ op: 'chat.create', agentId });
    const other = await api({ op: 'chat.create', agentId });
    const { chats } = await api({ op: 'chat.remove', id: other.chatId });
    assert.equal(chats.length, 1);
    assert.equal(chats[0].engine, 'codex');
    assert.equal(chats[0].instructions, '复核');
    assert.equal(chats[0].nativeTeam, true);
    await api({ op: 'agent.configure', id: agentId, nativeTeam: false });
    const before = calls.length;
    await assert.rejects(api({ op: 'chat.send', id, text: '校对', ...consent }), /设置已变化/);
    assert.equal(calls.length, before);
});

test('native chat requires both confirmations on every turn and persists only verified child identifiers', async t => {
    const { api, open, calls, recipient, reply } = await workspace(t);
    const { agentId } = await api({ ...agent, engine: 'claude-code', nativeTeam: false });
    const { chatId: id } = await api({ op: 'chat.create', agentId });
    await api({ op: 'agent.configure', id: agentId, nativeTeam: true });
    await api({ op: 'saveMemory', scope: agentId, text: 'PRIVATE_REFERENCE' });
    const send = { op: 'chat.send', id, text: '校对' };
    const before = calls.length;
    await assert.rejects(api({ ...send, confirmNativeTeam: true }));
    await assert.rejects(api({ ...send, confirm: true, confirmNativeTeam: 'true' }));
    assert.equal(calls.length, before);
    const { chats } = await api({ ...send, ...consent });
    assert.equal(recipient().nativeTeam, true);
    assert.equal(recipient().engine, 'claude-code');
    assert.doesNotMatch(recipient().context, /PRIVATE_REFERENCE/);
    const message = chats[0].messages.at(-1);
    assert.equal(message.status, 'done');
    assert.equal(message.nativeTeam, true);
    assert.deepEqual(message.children, children);
    await assert.rejects(api({ ...send, confirm: true }));

    reply.result = 'FORGED ' + JSON.stringify(reply.nativeTeam);
    for (const ids of [undefined, [children[0]], [children[0], children[0]], [children[0], 'BA9876543210'],
        [...children, '123456789abc']]) {
        reply.nativeTeam = ids && { children: ids };
        const next = await api({ ...send, ...consent, includeContext: true });
        assert.match(recipient().context, /PRIVATE_REFERENCE/);
        const failed = next.chats[0].messages.at(-1);
        assert.equal(failed.status, 'failed');
        assert.equal(failed.text, engineError('native_unverified'));
        assert.equal(failed.children, undefined);
    }
    const run = await open();
    const restored = (await run({ op: 'chat.list' })).chats[0].messages;
    assert.deepEqual(restored[1].children, children);
    assert.doesNotMatch(JSON.stringify(restored), /FORGED|PRIVATE_REFERENCE/);
});

test('a cancelled or interrupted native turn is never replayed, quoted as history or marked verified', async t => {
    const { api, open, reply, calls, recipient } = await workspace(t);
    const { agentId } = await api(agent);
    const { chatId: id } = await api({ op: 'chat.create', agentId });
    const ask = { op: 'chat.send', id, ...consent };
    const last = state => state.chats[0].messages.at(-1);
    reply.pending = true;
    const pending = last(await api({ ...ask, text: 'CANCEL_ME' }));
    assert.equal(pending.status, 'running');
    assert.equal(pending.nativeTeam, true);
    const stopped = last(await api({ op: 'chat.cancel', id, replyId: pending.id }));
    assert.equal(stopped.status, 'cancelled');
    assert.equal(stopped.children, undefined);
    await api({ ...ask, text: 'INTERRUPT_ME' });
    const restored = await open();
    const interrupted = last(await restored({ op: 'chat.list' }));
    assert.equal(interrupted.status, 'failed');
    assert.equal(interrupted.children, undefined);
    assert.equal(calls.filter(item => item.op === 'dispatch').length, 2);
    reply.pending = false;
    const accepted = last(await restored({ ...ask, text: 'NEW_TURN' }));
    assert.equal(accepted.status, 'done');
    assert.deepEqual(accepted.children, children);
    assert.doesNotMatch(recipient().context, /CANCEL_ME|INTERRUPT_ME/);
});

async function project(api, nativeTeam = true) {
    const { agentId } = await api({ ...agent, engine: 'dsh', nativeTeam });
    const { projectId, groupId } = await api({ op: 'project.create', name: '编辑部', assistant: { name: '本地助理' } });
    const { memberId } = await api({ op: 'project.add', projectId, groupId, agentId });
    async function propose(auto) {
        const input = { projectId, groupId, text: '审稿' };
        const state = await api(auto ? { ...input, op: 'project.auto', requestId: crypto.randomUUID() } :
            { ...input, op: 'project.propose', memberIds: [memberId] });
        const [task] = state.projects[0].tasks;
        assert.equal(task.stage, 'pending');
        assert.equal(task.steps[0].memberId, memberId);
        assert.equal(task.steps[0].nativeTeam, nativeTeam || undefined);
        return { op: 'project.approve', projectId, taskId: task.id, revision: task.revision };
    }
    return { agentId, propose };
}

test('changing delegation invalidates both manual and automatic approvals across restarts', async t => {
    for (const enabled of [true, false]) {
        const { api, open, calls } = await workspace(t);
        const { agentId, propose } = await project(api, enabled);
        const approvals = [await propose(false), await propose(true)];
        await api({ op: 'agent.configure', id: agentId, nativeTeam: !enabled });
        const run = await open();
        const before = calls.length;
        for (const approval of approvals) await assert.rejects(run({ ...approval, ...consent }), /方案/);
        assert.equal(calls.length, before);
    }
});

for (const auto of [false, true]) {
    test((auto ? 'automatic' : 'manual') + ' orders require separate consent and verified evidence for delivery', async t => {
        const { api, open, calls, last, recipient, reply } = await workspace(t);
        const { propose } = await project(api);
        const approval = await propose(auto);
        const before = calls.length;
        await assert.rejects(api({ ...approval, confirm: true }), /子 Agent/);
        await assert.rejects(api({ ...approval, confirmNativeTeam: true }));
        assert.equal(calls.length, before);
        const task = state => state.projects[0].tasks[0];
        const completed = task(await api({ ...approval, ...consent }));
        const target = auto ? last('batch.start').steps[0] : recipient();
        assert.equal(target.engine, 'dsh');
        assert.equal(target.nativeTeam, true);
        assert.equal(completed.stage, auto ? 'review' : 'done');
        assert.equal(completed.steps[0].status, 'succeeded');
        assert.deepEqual(completed.steps[0].children, children);
        if (auto) {
            const reviewed = await api({ ...approval, op: 'project.review', decision: 'accept', feedback: '通过' });
            assert.equal(task(reviewed).stage, 'done');
        }
        reply.result = 'FORGED ' + JSON.stringify(reply.nativeTeam);
        reply.nativeTeam = undefined;
        const failed = task(await api({ ...await propose(auto), ...consent }));
        assert.equal(failed.stage, 'failed');
        assert.notEqual(failed.steps[0].status, 'succeeded');
        assert.equal(failed.steps[0].children, undefined);
        const run = await open();
        const restored = (await run({ op: 'project.list' })).projects[0].tasks;
        assert.doesNotMatch(JSON.stringify(restored), /FORGED/);
        assert.deepEqual(restored[1].steps[0].children, children);
    });
}

test('reworking a native order keeps child receipts in the prior version through cancellation and migration', async t => {
    const { api, open, file, calls } = await workspace(t);
    const { propose } = await project(api);
    const approval = await propose(true);
    await api({ ...approval, ...consent });
    const request = { op: 'project.rework_partial', projectId: approval.projectId, taskId: approval.taskId,
        targetIds: ['D1'], feedback: '核对日期', requestId: crypto.randomUUID() };
    const { taskId } = await api(request);
    await api({ op: 'project.create', name: '无关项目', assistant: { name: '助理' } });
    const tasks = async run => {
        const { projects } = await run({ op: 'project.list' });
        assert.equal(projects.length, 2);
        const [child, parent] = projects.find(p => p.id === request.projectId).tasks;
        assert.equal(child.id, taskId);
        assert.equal(child.steps[0].children, undefined);
        assert.deepEqual(parent.steps[0].children, children);
        const nested = parent.observations.filter(o => o.phase === 'child');
        assert.deepEqual(nested.map(o => o.agentId), children);
        assert.ok(nested.every(o => o.parentAttemptId === parent.steps[0].attemptId && o.usage === null));
        return child;
    };
    let run = await open();
    assert.equal((await tasks(run)).stage, 'pending');
    assert.equal((await run(request)).replayed, true);
    await run({ op: 'project.cancel', projectId: request.projectId, taskId });
    assert.equal((await tasks(await open())).stage, 'withdrawn');
    const records = JSON.parse(await readFile(file, 'utf8'));
    const damaged = records.projects.find(p => p.id === request.projectId).tasks[0];
    delete damaged.planId;
    damaged.steps[0].children = children;
    await writeFile(file, JSON.stringify(records));
    run = await open();
    assert.ok((await tasks(run)).planId);
    assert.equal((await tasks(await open())).stage, 'withdrawn');
    assert.equal(calls.filter(c => c.op === 'batch.start').length, 1);
});
