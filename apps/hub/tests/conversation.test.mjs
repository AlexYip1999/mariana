import assert from 'node:assert/strict';
import { link, mkdtemp, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from '../server.mjs';
import { createService } from '../service.mjs';

async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-conversation-')));
    const dataDir = path.join(home, 'hub');
    let hub;
    t.after(async () => {
        await hub?.close();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
    });
    async function open() {
        await hub?.close();
        hub = await startHub({ home, dataDir, port: 0 });
        const { url } = hub;
        const token = (await (await fetch(url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1];
        return async (op, fields = {}) => {
            const response = await fetch(url + '/api', {
                method: 'POST', body: JSON.stringify({ ...fields, op }),
                headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token },
            });
            const result = await response.json();
            if (!result.ok) throw new Error(result.error);
            return result.data;
        };
    }
    return { open, home, dataDir };
}

async function settled(read) {
    for (let i = 0; i < 100; i++) {
        const value = await read();
        if ((value.stage ?? value.status) !== 'running') return value;
        await delay(50);
    }
    assert.fail('Offline operation did not settle');
}

test('the first team goal binds one conversation without a private turn, including retry and rollback', async t => {
    const { open } = await workspace(t);
    let api = await open();
    const { projectId, groupId } = await api('project.create', { name: '发布', assistant: { name: '助理' } });
    const input = { projectId, groupId, requestId: crypto.randomUUID(), text: '核对发布说明',
        conversationDraft: { instructions: 'PRIVATE_FIRST_BRIEF', name: '校对' } };
    await assert.rejects(api('project.auto', { ...input, groupId: crypto.randomUUID() }));
    assert.deepEqual((await api('chat.list')).chats, []);
    const result = await api('project.auto', input);
    assert.ok(result.conversationId);
    assert.equal(result.projects[0].tasks[0].conversationId, result.conversationId);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_FIRST_BRIEF'));
    api = await open();
    const again = await api('project.auto', input);
    assert.equal(again.taskId, result.taskId);
    assert.equal(again.conversationId, result.conversationId);
    assert.equal(again.projects[0].tasks.length, 1);
    await assert.rejects(api('project.auto', { ...input, text: '更换目标' }));
    const { chats } = await api('chat.list');
    assert.equal(chats.length, 1);
    assert.equal(chats[0].title, input.text);
    assert.equal(chats[0].name, '校对');
    assert.deepEqual(chats[0].messages, []);
    await api('chat.remove', { id: result.conversationId, keepTasks: true });
    await assert.rejects(api('project.auto', input));
    assert.deepEqual((await api('chat.list')).chats, []);
});

test('a refused first team goal rolls back promotion of an independent Agent across restart', async t => {
    const { open } = await workspace(t);
    let api = await open();
    const { chatId } = await api('chat.create', { name: '资料员', instructions: '核对原件' });
    const { profiles: [profile] } = await api('agent.list');
    const { projectId } = await api('project.create', { name: '校对' });
    const input = { projectId, groupId: crypto.randomUUID(), requestId: crypto.randomUUID(), text: '检查资料',
        conversationDraft: { agentId: profile.id, profileRevision: profile.revision } };
    await assert.rejects(api('project.auto', input));
    api = await open();
    const { chats } = await api('chat.list');
    assert.deepEqual(chats.map(c => c.id), [chatId]);
    assert.equal(chats[0].agentId, undefined);
    assert.equal(chats[0].instructions, '核对原件');
    assert.equal((await api('agent.list')).profiles[0].shared, false);
});

test('one conversation survives discussion, revision, approval, native execution, rework and acceptance', async t => {
    const { open } = await workspace(t);
    let api = await open();
    const { chatId: id } = await api('chat.create', { name: '助手', instructions: 'PRIVATE_ROLE' });
    const { chatId: other } = await api('chat.create', { name: '助手' });
    await api('chat.send', { id, text: 'PRIVATE_DISCUSSION' });
    const chat = async () => (await api('chat.list')).chats.find(c => c.id === id);
    assert.equal((await settled(async () => (await chat()).messages.at(-1))).status, 'done');
    const original = await chat();
    const { projectId, groupId } = await api('project.create', { name: '产品', assistant: { name: '助理' } });
    const scope = { projectId, groupId };
    const { memberId } = await api('project.add', { ...scope, name: '开发' });
    await api('project.add', { ...scope, name: '测试' });
    const text = '开发页面，然后测试交互';
    const task = async taskId => (await api('project.list')).projects[0].tasks.find(row => row.id === taskId);
    const { taskId: first } = await api('project.auto', { ...scope, requestId: crypto.randomUUID(), conversationId: id, text });
    const { taskId: manual } = await api('project.propose', {
        ...scope, conversationId: other, text: '另一个会话', memberIds: [memberId],
    });
    await assert.rejects(api('project.cancel', { projectId, taskId: manual, conversationId: id }), /会话/);
    const revise = { projectId, taskId: first, feedback: '检查操作路径' };
    await assert.rejects(api('project.revise', { ...revise, conversationId: other }), /会话/);
    const { taskId } = await api('project.revise', revise);
    api = await open();
    assert.equal((await task(first)).stage, 'withdrawn');
    const pending = await task(taskId);
    assert.equal(pending.conversationId, id);
    assert.equal(pending.text, text);
    assert.equal(pending.stage, 'pending');
    assert.deepEqual(pending.history, []);
    assert.deepEqual(pending.steps.map(step => step.after), [[], ['D1']]);
    const approve = { projectId, taskId, revision: pending.revision };
    await assert.rejects(api('project.approve', { ...approve, conversationId: other }), /会话/);
    await assert.rejects(api('project.approve', { ...approve, revision: 'stale' }), /方案/);
    await api('project.approve', { ...approve, conversationId: id });
    const delivered = await settled(() => task(taskId));
    assert.equal(delivered.stage, 'review');
    assert.ok(delivered.steps.every(s => s.status === 'succeeded' && s.result));
    const review = { projectId, taskId, decision: 'rework', feedback: '补充异常路径' };
    await assert.rejects(api('project.review', { ...review, conversationId: other }), /会话/);
    const { taskId: replacement } = await api('project.review', review);
    const updated = await task(replacement);
    assert.equal(updated.conversationId, id);
    assert.equal(updated.stage, 'pending');
    assert.equal(updated.parentId, taskId);
    await api('project.approve', { projectId, taskId: replacement, revision: updated.revision });
    assert.equal((await settled(() => task(replacement))).stage, 'review');
    await api('project.review', { projectId, taskId: replacement, decision: 'accept', feedback: '通过' });
    api = await open();
    const { tasks } = (await api('project.list')).projects[0];
    assert.deepEqual(tasks.filter(row => row.conversationId === id).map(row => row.stage), ['done', 'rejected', 'withdrawn']);
    assert.equal(tasks[0].reviewNote, '通过');
    assert.equal((await task(manual)).conversationId, other);
    assert.doesNotMatch(JSON.stringify(tasks), /PRIVATE/);
    assert.deepEqual(await chat(), original);
});

test('deletion requires consent, keeps work in its project and prevents stale or retroactive links', async t => {
    const { open, dataDir } = await workspace(t);
    let api = await open();
    const { chatId: id } = await api('chat.create', { name: '助手' });
    const { chatId: other } = await api('chat.create', { name: '助手' });
    const { projectId, groupId, projects } = await api('project.create', { name: '项目', assistant: { name: '助理' } });
    const input = { projectId, groupId, text: '撰写文档', memberIds: [projects[0].groups[0].leadId] };
    for (const op of ['project.auto', 'project.propose']) {
        for (const conversationId of [null, '', projectId]) {
            await assert.rejects(api(op, { ...input, conversationId }), /会话/);
        }
    }
    const { taskId: legacy } = await api('project.auto', { ...input, requestId: crypto.randomUUID() });
    await assert.rejects(api('project.revise', { projectId, taskId: legacy, feedback: '更新', conversationId: id }), /会话/);
    await api('project.propose', { ...input, conversationId: other });
    const proposal = await api('project.auto', { ...input, requestId: crypto.randomUUID(), conversationId: id });
    const [{ conversationId, ...detached }, unrelated, standalone] = proposal.projects[0].tasks;
    assert.equal(conversationId, id);
    assert.ok(!Object.hasOwn(standalone, 'conversationId'));
    await assert.rejects(api('chat.remove', { id }), /保留任务/);
    assert.deepEqual((await api('project.list')).projects, proposal.projects);
    // A failed second write must restore the link in projects.json.
    const linked = path.join(dataDir, 'linked.json');
    await link(path.join(dataDir, 'chats.json'), linked);
    await assert.rejects(api('chat.remove', { id, keepTasks: true }), /Unsafe/);
    await unlink(linked);
    api = await open();
    assert.deepEqual((await api('project.list')).projects, proposal.projects);
    await api('chat.remove', { id, keepTasks: true });
    api = await open();
    assert.deepEqual((await api('chat.list')).chats.map(chat => chat.id), [other]);
    await assert.rejects(api('project.auto', { ...input, conversationId: id }), /会话/);
    const tasks = async () => (await api('project.list')).projects[0].tasks;
    assert.deepEqual(await tasks(), [detached, unrelated, standalone]);
    await api('project.approve', { projectId, taskId: detached.id, revision: detached.revision });
    assert.equal((await settled(async () => (await tasks())[0])).stage, 'review');
});

test('linked native requests use only member context, and deleting the chat cannot interrupt a batch', async t => {
    const { home, dataDir } = await workspace(t);
    const calls = [];
    const order = { id: 'D1', goal: '撰写文档', reason: '擅长写作', acceptance: '提交文档', after: [] };
    const host = { async call(input) {
        const { op, task } = input;
        calls.push(input);
        if (op === 'capabilities') return { acp: true };
        if (op === 'plan') return input.definition;
        if (op === 'dispatch') return { tasks: [{ id: task, stage: 'done', result: 'PRIVATE_REPLY' }] };
        if (op === 'status') return {
            tasks: [{ id: task, stage: 'done', result: JSON.stringify({ steps: [order] }) }],
        };
        if (op === 'batch.start') return {
            stage: 'running', steps: [{ id: 'D1', status: 'running' }], events: [{ id: 'D1', status: 'running' }],
        };
        if (op === 'batch.status') return {
            stage: 'done', steps: [{ id: 'D1', status: 'succeeded', result: '已交付' }],
            events: [{ id: 'D1', status: 'running' }, { id: 'D1', status: 'succeeded' }],
        };
    } };
    const api = await createService({ home, dataDir, host });
    const { chatId: id } = await api({ op: 'chat.create', engine: 'codex', name: 'PRIVATE_AGENT' });
    const scope = 'chat/' + id + '/agent';
    await api({ op: 'saveMemory', scope, text: 'PRIVATE_MEMORY' });
    await api({ op: 'chat.send', id, confirm: true, text: 'PRIVATE_TEXT', includeContext: true });
    assert.match(JSON.stringify(calls), /PRIVATE_MEMORY/);
    calls.length = 0;
    const { projectId, groupId, projects } = await api({
        op: 'project.create', name: '项目', assistant: { name: '项目助理', engine: 'codex' },
    });
    const plannerId = projects[0].groups[0].leadId;
    Object.assign(order, { memberId: plannerId, groupId });
    await api({ op: 'saveMemory', scope: 'member/' + projectId + '/' + plannerId, text: 'MEMBER_MEMORY' });
    const create = { op: 'project.auto', projectId, groupId, conversationId: id, plannerId, includeContext: true, text: '写文档',
        requestId: crypto.randomUUID(), plannerRevision: projects[0].groups[0].plannerRevision };
    await assert.rejects(api(create), /确认/);
    const { taskId } = await api({ ...create, confirmPlanner: true });
    const [pending] = (await api({ op: 'project.list' })).projects[0].tasks;
    const approve = { op: 'project.approve', projectId, taskId, revision: pending.revision, includeContext: true };
    await assert.rejects(api(approve), /确认/);
    const started = await api({ ...approve, confirm: true });
    assert.equal(started.projects[0].tasks[0].stage, 'running');
    assert.match(JSON.stringify(calls.find(c => c.op === 'start')), /MEMBER_MEMORY/);
    assert.match(JSON.stringify(calls.find(c => c.op === 'batch.start')), /MEMBER_MEMORY/);
    assert.doesNotMatch(JSON.stringify(calls), /PRIVATE/);
    assert.ok(!JSON.stringify(calls).includes(id));
    const remove = { op: 'chat.remove', id, keepTasks: true };
    await assert.rejects(api(remove), /解除/);
    const memory = (await api({ op: 'index' })).memories.find(m => m.scope === scope);
    await api({ op: 'deleteMemory', id: memory.id, scope });
    await Promise.all([api(remove), assert.rejects(api({ ...create, confirmPlanner: true }), /会话/)]);
    const [done] = (await api({ op: 'project.list' })).projects[0].tasks;
    assert.equal(done.stage, 'review');
    assert.equal(done.conversationId, undefined);
    assert.deepEqual(done.history.map(event => event.status), ['running', 'succeeded']);
    assert.equal(calls.filter(c => c.op === 'batch.start').length, 1);
});
