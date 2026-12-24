import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../service.mjs';

// Inspect private native payloads without starting an adapter or using an account.
async function fixture(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-member-resources-')));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
    const dataDir = path.join(home, 'hub');
    const calls = [];
    const orders = [];
    const active = new Map();
    const host = { async call(request) {
        const { op, definition, id, task, steps } = request;
        calls.push(structuredClone(request));
        if (op === 'capabilities') return { acp: true };
        if (op === 'plan') return definition;
        if (op === 'start') active.set(definition.id, {});
        if (op === 'dispatch') {
            active.set(id, { tasks: [{ id: task, stage: 'done', result: 'done', history: [], step: 0 }] });
            return active.get(id);
        }
        if (op === 'status') {
            const row = active.get(id).tasks[0];
            return { tasks: [{ ...row, result: JSON.stringify({ steps: orders }) }] };
        }
        if (op === 'batch.start') return {
            stage: 'done', events: [],
            steps: steps.map(step => ({ id: step.id, status: 'succeeded', result: 'OK' })),
        };
        if (op === 'stop' || op === 'batch.stop') active.delete(id);
    } };
    const open = () => createService({ home, dataDir, host });
    const api = await open();
    async function skill(id, text) {
        const folder = path.join(home, '.agents', 'skills', id);
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, 'SKILL.md'), text);
    }
    async function bind(scope, id) {
        await skill(id, 'PRIVATE_SKILL_' + id);
        await api({ op: 'setBindings', role: scope, skills: [id] });
        await api({ op: 'saveMemory', scope, text: 'PRIVATE_MEMORY_' + id });
    }
    const last = op => calls.findLast(row => row.op === op);
    const members = () => last('start').definition.steps.flatMap(step => step.members);
    const saved = name => readFile(path.join(dataDir, name + '.json'), 'utf8');
    return { api, open, calls, orders, bind, last, members, saved, skill };
}

test('Hub validates exact resource ownership without colliding with old workflow names', async t => {
    const { api, open, bind } = await fixture(t);
    const { chatId } = await api({ op: 'chat.create', name: '助手' });
    const scope = 'chat/' + chatId + '/agent';
    const { projectId, projects } = await api({ op: 'project.create', name: '游戏', assistant: { name: '助理' } });
    const memberId = projects[0].groups[0].leadId;
    const { projectId: other } = await api({ op: 'project.create', name: '文档' });
    const seat = 'member/' + projectId + '/' + memberId;
    await bind(scope, 'personal');
    await bind(seat, 'planner');
    const { teams, agents, memories, bindings, skills } = await (await open())({ op: 'index' });
    assert.deepEqual(agents, [
        { scope, label: '助手', engine: 'offline' }, { scope: seat, label: '游戏 · 助理', engine: 'offline' },
    ]);
    assert.doesNotMatch(JSON.stringify({ skills, agents, bindings }), /PRIVATE/);
    for (const unknown of ['chat/' + chatId, scope + '/more', 'member/' + other + '/' + memberId, 'chat/' + memberId + '/agent']) {
        await assert.rejects(api({ op: 'saveMemory', scope: unknown, text: 'x' }));
        await assert.rejects(api({ op: 'setBindings', role: unknown, skills: [] }));
    }
    for (const id of ['chat', 'member']) {
        await api({ op: 'save', definition: { ...teams[0], id } });
        await api({ op: 'remove', id });
    }
    const del = { op: 'deleteMemory', id: memories.find(m => m.scope === scope).id };
    await assert.rejects(api({ ...del, scope: seat }));
    const remove = { op: 'chat.remove', id: chatId };
    await assert.rejects(api(remove), /解除/);
    await api({ op: 'setBindings', role: scope, skills: [] });
    await assert.rejects(api(remove), /解除/);
    await api({ ...del, scope });
    await api(remove);
    await assert.rejects(api({ op: 'saveMemory', scope, text: 'x' }));
    assert.deepEqual((await api({ op: 'index' })).memories.map(m => m.scope), [seat]);
});

test('single-agent resources are opt-in per turn, pinned and prioritized over older history', async t => {
    const { api, calls, bind, members, saved, skill } = await fixture(t);
    const { chatId: id } = await api({ op: 'chat.create', name: '校对', engine: 'codex' });
    const { chatId: other } = await api({ op: 'chat.create', name: '校对' });
    const scope = 'chat/' + id + '/agent';
    await bind(scope, 'proof');
    await bind('chat/' + other + '/agent', 'offline');
    const send = { op: 'chat.send', id, confirm: true, text: 'check', includeContext: true };
    await assert.rejects(api({ ...send, confirm: false }));
    await api({ ...send, id: other });
    assert.doesNotMatch(members()[0].context, /PRIVATE/);
    await api({ ...send, includeContext: 'true' });
    assert.doesNotMatch(members()[0].context, /PRIVATE/);
    await api(send);
    assert.match(members()[0].context, /check[\s\S]*PRIVATE_SKILL_proof[\s\S]*PRIVATE_MEMORY_proof/);
    assert.doesNotMatch(members()[0].context, /offline/);
    await api({ ...send, includeContext: false });
    assert.doesNotMatch(members()[0].context, /PRIVATE/);
    await skill('proof', 'updated');
    const count = calls.length;
    await assert.rejects(api(send), /技能有变化/);
    assert.equal(calls.length, count);
    await skill('large', 'X'.repeat(32690));
    await api({ op: 'setBindings', role: scope, skills: ['large'] });
    await api(send);
    const context = members()[0].context;
    assert.equal(context, 'Skill large\n' + 'X'.repeat(32690) + '\n\nMemory\nPRIVATE_MEMORY_proof');
    assert.ok(Buffer.byteLength(context) <= 32768);
    assert.doesNotMatch(await saved('chats'), /PRIVATE|XXX/);
});

test('a changed resource snapshot invalidates consent before chat, planning or dispatch', async t => {
    const { api, open, skill, calls, members, orders, last } = await fixture(t);
    const revision = async () => (await api({ op: 'index' })).contextRevision;
    async function stale(input) {
        const before = calls.length;
        await assert.rejects(api(input), /重新确认/);
        assert.equal(calls.length, before);
    }
    const { chatId: id } = await api({ op: 'chat.create', name: '校对', engine: 'codex' });
    const bind = { op: 'setBindings', role: 'chat/' + id + '/agent', skills: ['proof'] };
    await skill('proof', 'first');
    await api(bind);
    const send = { op: 'chat.send', id, confirm: true, text: '检查', includeContext: true, contextRevision: await revision() };
    assert.match(send.contextRevision, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await (await open())({ op: 'index' })).contextRevision, send.contextRevision);
    // Same binding name and byte count, newly pinned skill content.
    await skill('proof', 'other');
    await api(bind);
    await stale(send);
    await stale({ ...send, contextRevision: null });
    await api({ ...send, includeContext: false });
    assert.doesNotMatch(members()[0].context, /other/);
    await api({ ...send, contextRevision: await revision() });
    assert.match(members()[0].context, /other/);

    const { projectId, groupId, projects } = await api({
        op: 'project.create', name: '项目', assistant: { name: '项目助理', engine: 'codex' },
    });
    const plannerId = projects[0].groups[0].leadId;
    const project = { projectId, groupId, conversationId: id, text: '交付' };
    const { memberId, projects: roster } = await api({ ...project, op: 'project.add', name: '校对', engine: 'dsh' });
    orders.push({ id: 'D1', groupId, memberId, goal: '核对', reason: '擅长校对', acceptance: '反馈', after: [] });
    const plan = { ...project, op: 'project.auto', plannerId, confirmPlanner: true, includeContext: true,
        requestId: crypto.randomUUID(), plannerRevision: roster[0].groups[0].plannerRevision };
    const planner = 'member/' + projectId + '/' + plannerId;
    await api({ op: 'saveMemory', scope: planner, text: '初版' });
    const initial = await revision();
    await api({ op: 'saveMemory', scope: planner, text: '新增' });
    await stale({ ...plan, contextRevision: initial });
    assert.deepEqual((await api({ op: 'project.list' })).projects[0].tasks, []);
    const contextRevision = await revision();
    await api({ ...plan, contextRevision });
    assert.match(members()[0].context, /新增/);
    const [batch] = (await api({ op: 'project.list' })).projects[0].tasks;
    const manual = await api({ ...project, op: 'project.propose', memberIds: [memberId] });
    const approve = { op: 'project.approve', projectId, confirm: true, includeContext: true, contextRevision };
    await api({ op: 'saveMemory', scope: 'member/' + projectId + '/' + memberId, text: '执行要求' });
    await stale({ ...approve, taskId: manual.taskId });
    await stale({ ...approve, taskId: batch.id, revision: batch.revision });
    const revise = { ...plan, op: 'project.revise', taskId: batch.id, feedback: '补充', contextRevision };
    await assert.rejects(api(revise), /请求标识已用于创建任务/);
    await stale({ ...revise, requestId: crypto.randomUUID() });
    const { tasks } = (await api({ op: 'project.list' })).projects[0];
    assert.deepEqual(tasks.map(task => task.stage), ['pending', 'pending']);
    await api({ ...approve, taskId: batch.id, revision: batch.revision, contextRevision: await revision() });
    assert.match(last('batch.start').steps[0].context, /执行要求/);
});

test('manual, planner and batch dispatch only attach the correct private materials after separate consent', async t => {
    const { api, orders, bind, last, members, saved, skill } = await fixture(t);
    const created = await api({ op: 'project.create', name: '项目', assistant: { name: '编排', engine: 'codex' } });
    const { projectId, groupId } = created;
    const plannerId = created.projects[0].groups[0].leadId;
    const project = { projectId, groupId };
    const targets = [];
    await bind('member/' + projectId + '/' + plannerId, 'planner');
    for (const engine of ['dsh', 'offline', 'claude-code']) {
        const { memberId } = await api({ op: 'project.add', ...project, name: engine, engine });
        await bind('member/' + projectId + '/' + memberId, engine);
        targets.push(memberId);
    }
    for (const [i, memberId] of [...targets, targets[0]].entries()) {
        orders.push({ id: 'D' + (i + 1), groupId, memberId, goal: 'check', reason: 'ability',
            acceptance: 'report', after: i ? ['D' + i] : [] });
    }
    function checkContext(work) {
        assert.equal(work[0].context, 'Skill dsh\nPRIVATE_SKILL_dsh\n\nMemory\nPRIVATE_MEMORY_dsh');
        assert.equal(work[1].context, undefined);
        assert.equal(work[2].context, 'Skill claude-code\nPRIVATE_SKILL_claude-code\n\nMemory\nPRIVATE_MEMORY_claude-code');
    }
    const approve = { ...project, op: 'project.approve', confirm: true, includeContext: true };
    const manual = await api({ ...project, op: 'project.propose', memberIds: targets, text: '核对' });
    assert.doesNotMatch(JSON.stringify(last('plan')), /PRIVATE/);
    await api({ ...approve, taskId: manual.taskId });
    checkContext(members());
    const prompt = { ...project, plannerId, confirmPlanner: true, includeContext: true,
        plannerRevision: manual.projects[0].groups[0].plannerRevision };
    const latest = async () => (await api({ op: 'project.list' })).projects[0].tasks[0];
    await api({ ...prompt, op: 'project.auto', requestId: crypto.randomUUID(), text: '交付' });
    assert.equal(members()[0].context, 'Skill planner\nPRIVATE_SKILL_planner\n\nMemory\nPRIVATE_MEMORY_planner');
    assert.doesNotMatch(members()[0].instructions, /PRIVATE/);
    const first = await latest();
    assert.equal(first.stage, 'pending');
    await api({ ...approve, includeContext: false, taskId: first.id, revision: first.revision });
    assert.doesNotMatch(JSON.stringify(last('batch.start')), /PRIVATE/);
    await api({ ...prompt, op: 'project.review', taskId: first.id, decision: 'rework', feedback: '补充', includeContext: false });
    assert.equal(members()[0].context, undefined);
    const second = await latest();
    await api({ ...prompt, op: 'project.revise', taskId: second.id, feedback: '改派' });
    assert.match(members()[0].context, /PRIVATE_MEMORY_planner/);
    const third = await latest();
    const command = { ...approve, taskId: third.id, revision: third.revision };
    await skill('dsh', 'changed');
    await assert.rejects(api(command), /技能有变化/);
    assert.equal((await latest()).stage, 'pending');
    await skill('dsh', 'PRIVATE_SKILL_dsh');
    await api(command);
    const work = last('batch.start').steps;
    checkContext(work);
    assert.equal(work[0].context, work[3].context);
    assert.equal((await latest()).stage, 'review');
    assert.doesNotMatch(await saved('projects'), /PRIVATE/);
});
