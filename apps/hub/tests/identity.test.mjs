import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../service.mjs';

// Inspect what would be sent to each engine without using a local account.
async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-identity-')));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
    const dataDir = path.join(home, 'hub');
    const calls = [];
    const orders = [];
    const host = { async call(request) {
        calls.push(structuredClone(request));
        const { op, definition, task, steps } = request;
        if (op === 'capabilities') return { acp: true };
        if (op === 'plan') return definition;
        if (op === 'dispatch' || op === 'status') {
            const result = op === 'status' ? JSON.stringify({ steps: orders }) : 'OK';
            return { tasks: [{ id: task, stage: 'done', step: 0, history: [], result }] };
        }
        if (op === 'batch.start') return {
            stage: 'done', events: [], steps: steps.map(({ id }) => ({ id, status: 'succeeded', result: 'OK' })),
        };
        assert.ok(['start', 'stop', 'batch.stop'].includes(op), 'Unexpected host operation ' + op);
    } };
    const open = () => createService({ home, dataDir, host });
    const api = await open();
    const saved = name => readFile(path.join(dataDir, name + '.json'), 'utf8');
    const last = op => calls.findLast(request => request.op === op);
    const recipient = () => last('start').definition.steps[0].members[0];
    async function bind(scope, key) {
        const folder = path.join(home, '.agents', 'skills', key);
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, 'SKILL.md'), 'SKILL_' + key);
        await api({ op: 'setBindings', role: scope, skills: [key] });
        await api({ op: 'saveMemory', scope, text: 'MEMORY_' + key });
    }
    return { api, open, saved, bind, calls, orders, last, recipient };
}

test('external planning pins the confirmed branch and lead across creation, revision and rework', async t => {
    const { api, calls, orders, recipient, saved } = await workspace(t);
    const { agentId } = await api({ op: 'agent.create', name: '编辑助理', engine: 'codex', instructions: 'FIRST_RULE' });
    const { projectId } = await api({ op: 'project.create', name: '出版' });
    const { groupId } = await api({ op: 'project.group', projectId, parentId: projectId, agentId, name: '教材' });
    const scope = { projectId, groupId };
    const nested = await api({ op: 'project.group', projectId, parentId: groupId, name: '编校' });
    const snapshot = async () => (await api({ op: 'project.list' })).projects[0];
    const consent = async () => {
        const group = (await snapshot()).groups.find(g => g.id === groupId);
        assert.match(group.plannerRevision, /^[\w-]{43}$/);
        return { confirmPlanner: true, plannerId: group.leadId, plannerRevision: group.plannerRevision };
    };
    const original = await consent();
    const create = { ...scope, ...original, op: 'project.auto', text: '校对', requestId: crypto.randomUUID() };
    await api({ op: 'project.add', projectId, groupId: projectId, name: 'OUT_OF_SCOPE' });
    assert.deepEqual(await consent(), original);
    const { memberId } = await api({ op: 'project.add', projectId, groupId: nested.groupId,
        name: '新增岗位', skills: ['校对'], instructions: 'WORKER_ONLY' });
    const changed = await consent();
    assert.notEqual(changed.plannerRevision, original.plannerRevision);
    const before = await saved('projects');
    for (const plannerRevision of [undefined, '', original.plannerRevision]) {
        await assert.rejects(api({ ...create, plannerRevision }), /重新确认/);
    }
    assert.equal(await saved('projects'), before);
    assert.equal(calls.filter(c => ['start', 'dispatch'].includes(c.op)).length, 0);
    orders.push({ id: 'D1', memberId, groupId: nested.groupId, goal: '检查', reason: '校对', acceptance: '报告', after: [] });
    const { taskId } = await api({ ...create, ...changed });
    assert.match(recipient().instructions, /新增岗位/);
    assert.doesNotMatch(recipient().instructions, /WORKER_ONLY|OUT_OF_SCOPE/);
    assert.doesNotMatch(JSON.stringify(calls), /plannerRevision|requestId/);
    const [pending] = (await snapshot()).tasks;
    assert.equal(pending.stage, 'pending');

    await api({ op: 'agent.configure', id: agentId, instructions: 'NEW_RULE' });
    const revise = { op: 'project.revise', ...scope, taskId, feedback: '补充说明', ...changed };
    await assert.rejects(api(revise), /重新确认/);
    assert.deepEqual((await snapshot()).tasks, [pending]);
    const revised = await api({ ...revise, ...await consent() });
    assert.match(recipient().instructions, /NEW_RULE/);
    const [second] = (await snapshot()).tasks;
    assert.equal(second.id, revised.taskId);
    const approved = await api({ ...scope, op: 'project.approve', taskId: second.id, revision: second.revision });
    const review = approved.projects[0].tasks[0];
    assert.equal(review.stage, 'review');
    const rework = { ...scope, op: 'project.review', decision: 'rework', taskId: second.id, feedback: '核对', ...await consent() };
    await api({ ...scope, op: 'project.skills', memberId, skills: ['编审'] });
    await assert.rejects(api(rework), /重新确认/);
    assert.deepEqual((await snapshot()).tasks[0], review);
    assert.equal(calls.filter(c => c.op === 'dispatch').length, 2);
    const replacement = await api({ ...rework, ...await consent() });
    assert.match(recipient().instructions, /编审/);
    assert.equal(replacement.projects[0].tasks[1].stage, 'rejected');
    assert.equal((await snapshot()).tasks[0].stage, 'pending');
    assert.equal(calls.filter(c => c.op === 'dispatch').length, 3);
    assert.doesNotMatch(await saved('projects'), /plannerRevision|NEW_RULE/);
});

test('simultaneous retries share one external plan across confirmation changes, restarts and archival', async t => {
    const { api, calls, orders, open, saved } = await workspace(t);
    const { projectId, groupId, projects } = await api({ op: 'project.create', name: '编辑室',
        assistant: { name: '编辑助理', engine: 'codex' } });
    const { leadId: plannerId, plannerRevision } = projects[0].groups[0];
    const { chatId: conversationId } = await api({ op: 'chat.create', name: '讨论稿' });
    const input = { op: 'project.auto', projectId, groupId, text: '审稿', conversationId, plannerId,
        confirmPlanner: true, plannerRevision, requestId: crypto.randomUUID() };
    orders.push({ id: 'D1', groupId, memberId: plannerId, goal: '审稿', reason: '编辑', acceptance: '核对', after: [] });
    for (const requestId of [null, undefined, 'bad', {}, 'x'.repeat(1000)]) {
        await assert.rejects(api({ ...input, requestId }), /请求标识/);
    }
    const [created, ...retries] = await Promise.all(Array.from({ length: 5 }, () => api({ ...input })));
    const { taskId } = created;
    assert.equal(created.projects[0].tasks[0].stage, 'planning');
    assert.ok(retries.every(r => r.replayed && r.taskId === taskId && r.projects[0].tasks.length === 1));
    assert.equal(calls.filter(c => c.op === 'start').length, 1);
    assert.equal(calls.filter(c => c.op === 'dispatch').length, 1);
    const { projects: [project] } = await api({ op: 'project.list' });
    assert.equal(project.tasks[0].stage, 'pending');
    assert.equal(project.submissions, undefined);
    const before = await saved('projects');
    const resumed = await open();
    for (const change of [{ text: '不同任务' }, { conversationId: undefined }, { groupId: crypto.randomUUID() },
        { includeContext: true }, { plannerRevision: 'different' }, { op: 'project.propose', memberIds: [plannerId] }]) {
        await assert.rejects(resumed({ ...input, ...change }), /请求标识/);
    }
    const replay = await resumed(input);
    assert.equal(replay.taskId, taskId);
    assert.deepEqual(replay.projects[0].tasks, project.tasks);
    assert.equal(await saved('projects'), before);
    const other = await resumed({ ...input, requestId: crypto.randomUUID() });
    assert.notEqual(other.taskId, taskId);
    assert.equal(other.projects[0].tasks.length, 2);
    await resumed({ op: 'project.list' });
    await resumed({ op: 'project.add', projectId, groupId, name: '新成员' });
    assert.equal((await resumed(input)).taskId, taskId);
    await resumed({ op: 'project.cancel', projectId, taskId });
    await resumed({ op: 'project.archiveTasks', projectId, confirm: true });
    const reopen = await open();
    await assert.rejects(reopen(input), /已归档/);
    assert.equal((await reopen({ op: 'project.list' })).projects[0].tasks.length, 1);
    const different = await reopen({ op: 'project.create', name: '另一项目', assistant: { name: '负责人' } });
    await assert.rejects(reopen({ op: 'project.auto', requestId: input.requestId, text: input.text,
        projectId: different.projectId, groupId: different.groupId }), /其他项目/);
    assert.equal(calls.filter(c => c.op === 'dispatch').length, 2);
});

test('releasing a local seat with private resources requires keeping its identity or removing the resources', async t => {
    const { api, open, bind, saved } = await workspace(t);
    const { projectId, groupId } = await api({ op: 'project.create', name: '甲' });
    const { memberId } = await api({ op: 'project.add', projectId, groupId, name: '审稿', instructions: '核对原稿' });
    const id = 'member/' + projectId + '/' + memberId;
    await bind(id, 'proof');
    const before = await saved('resources');
    const release = { projectId, groupId, memberId, confirm: true };
    await assert.rejects(api({ op: 'project.leave', ...release }), /共享档案/);
    await assert.rejects(api({ op: 'project.archive', ...release }), /共享档案/);
    assert.equal((await api({ op: 'project.list' })).projects[0].members.length, 1);
    await api({ op: 'agent.configure', id, instructions: '核对原稿' });
    await api({ op: 'project.leave', ...release });
    await api({ op: 'project.archive', ...release });
    const reload = await open();
    const profile = (await reload({ op: 'agent.list' })).profiles.find(p => p.id === id);
    assert.deepEqual(profile.members, []);
    assert.equal(profile.instructions, '核对原稿');
    assert.equal(await saved('resources'), before);
    await assert.rejects(reload({ op: 'agent.remove', id }), /记忆/);
});

test('legacy names stay distinct while one identity can hold seats across projects and groups', async t => {
    const { api, open, saved, bind } = await workspace(t);
    const name = '校对';
    const { chatId } = await api({ op: 'chat.create', name, engine: 'codex', instructions: '关注术语' });
    const agentId = 'chat/' + chatId + '/agent';
    const { projectId, groupId } = await api({ op: 'project.create', name: '甲' });
    const add = { op: 'project.add', projectId, groupId };
    const { memberId } = await api({ ...add, name, engine: 'codex', instructions: '关注标点' });
    const other = 'member/' + projectId + '/' + memberId;
    await bind(agentId, 'proof');
    const originals = await Promise.all(['chats', 'projects', 'resources'].map(saved));
    const reopened = await open();
    const { profiles } = await reopened({ op: 'agent.list' });
    assert.deepEqual(profiles.map(p => p.id).sort(), [agentId, other]);
    assert.equal(profiles.find(p => p.id === agentId).instructions, '关注术语');
    assert.equal(profiles.find(p => p.id === other).instructions, '关注标点');
    assert.deepEqual(await Promise.all(['chats', 'projects', 'resources'].map(saved)), originals);

    // A failed enrollment must not turn an independent chat into a shared profile.
    await assert.rejects(reopened({ ...add, agentId, name }));
    assert.equal((await reopened({ op: 'agent.list' })).profiles.find(p => p.id === agentId).shared, false);
    const { memberId: seat } = await reopened({ ...add, agentId, name: '术语审查' });
    assert.notEqual(seat, memberId);
    await assert.rejects(reopened({ ...add, agentId, name: '再次加入' }));
    const group = await reopened({ op: 'project.group', projectId, parentId: groupId, name: '编校组' });
    const child = await reopened({ ...add, groupId: group.groupId, agentId });
    assert.equal(child.memberId, seat);
    assert.equal(child.projects[0].members.length, 2);
    const second = await reopened({ op: 'project.create', name: '乙', assistant: { agentId, name: '质量助理' } });
    const lead = second.projects[0].groups[0].leadId;
    assert.notEqual(lead, seat);
    const edit = { op: 'agent.configure', id: agentId, name: '共享审稿人', instructions: '新职责', skills: ['审稿'] };
    const updated = await reopened(edit);
    const { revision } = updated.profiles.find(p => p.id === agentId);
    const skills = { op: 'project.skills', projectId, memberId: seat, skills: ['审稿', '校对'], profileRevision: revision };
    await reopened(skills);
    await assert.rejects(reopened({ ...edit, revision }));
    await assert.rejects(reopened({ ...skills, skills: [] }));
    await assert.rejects(reopened({ op: 'chat.create', agentId, profileRevision: revision }));
    await assert.rejects(reopened({ op: 'chat.configure', id: chatId, name, instructions: '覆盖其他岗位' }));
    const reload = await open();
    const profile = (await reload({ op: 'agent.list' })).profiles.find(p => p.id === agentId);
    assert.equal(profile.name, '共享审稿人');
    assert.equal(profile.shared, true);
    assert.deepEqual(profile.chats.map(chat => chat.id), [chatId]);
    assert.deepEqual(new Set(profile.members.map(m => m.memberId)), new Set([seat, lead]));
    assert.deepEqual(profile.skills, ['审稿', '校对']);
    const { projects } = await reload({ op: 'project.list' });
    const members = projects.flatMap(p => p.members);
    for (const [id, title] of [[lead, '质量助理'], [seat, '术语审查']]) {
        const member = members.find(m => m.id === id);
        assert.equal(member.agentId, agentId);
        assert.equal(member.name, title);
        assert.equal(member.instructions, '新职责');
        assert.deepEqual(member.skills, profile.skills);
    }
    assert.equal(members.find(m => m.id === memberId).instructions, '关注标点');
    assert.equal((await reload({ op: 'chat.list' })).chats[0].instructions, '新职责');
    await reload({ op: 'chat.remove', id: chatId });
    const restored = await open();
    await restored({ op: 'saveMemory', scope: agentId, text: '补充术语' });
    const { agents, bindings, memories } = await restored({ op: 'index' });
    assert.deepEqual(agents.map(a => a.scope).sort(), [agentId, other]);
    assert.doesNotMatch(JSON.stringify(agents), /新职责|SKILL_|MEMORY_/);
    assert.deepEqual(bindings[agentId], ['proof']);
    assert.deepEqual(memories.map(m => m.scope), [agentId, agentId]);
    const { chats } = await restored({ op: 'chat.create', agentId });
    assert.equal(chats[0].instructions, '新职责');
    assert.deepEqual(chats[0].messages, []);
});

test('shared agent materials follow chat, planner, manual and batch dispatch without carrying transcripts', async t => {
    const { api, open, saved, bind, orders, last, recipient } = await workspace(t);
    const { chatId } = await api({ op: 'chat.create', name: '编排', engine: 'codex', instructions: 'PLAN_RULE' });
    const planner = 'chat/' + chatId + '/agent';
    const send = { op: 'chat.send', id: chatId, text: 'CHAT_ONLY_A', confirm: true };
    await api(send);
    const source = await api({ op: 'project.create', name: '原项目' });
    const sourceGroup = { projectId: source.projectId, groupId: source.groupId };
    const editor = await api({ op: 'project.add', ...sourceGroup, engine: 'dsh', name: '编辑',
        instructions: 'EDITOR_RULE', skills: ['文案'] });
    const writer = 'member/' + source.projectId + '/' + editor.memberId;
    await bind(planner, 'plan');
    await bind(writer, 'write');
    const { chatId: sibling } = await api({ op: 'chat.create', agentId: planner, name: '另一次讨论' });
    const { chatId: privateChat } = await api({ op: 'chat.create', agentId: writer });
    const assistant = { agentId: planner, name: '发布助理' };
    const { projectId, groupId, projects } = await api({ op: 'project.create', name: '发布', assistant });
    const plannerId = projects[0].groups[0].leadId;
    const { memberId, projects: roster } = await api({ op: 'project.add', projectId, groupId, agentId: writer, name: '撰稿' });
    const worker = await api({ op: 'project.add', ...sourceGroup, agentId: planner, name: '复核' });
    const run = await open();
    await run({ ...send, id: sibling, text: 'CHAT_ONLY_B' });
    assert.equal(recipient().context, '[]');
    await run({ ...send, text: '跟进', includeContext: true });
    assert.match(recipient().context, /CHAT_ONLY_A[\s\S]*SKILL_plan[\s\S]*MEMORY_plan/);
    assert.doesNotMatch(recipient().context, /CHAT_ONLY_B/);
    await run({ ...send, id: privateChat, text: 'CHAT_ONLY_C', includeContext: true });
    assert.equal(recipient().engine, 'dsh');
    assert.match(recipient().instructions, /EDITOR_RULE/);
    const materials = key => 'Skill ' + key + '\nSKILL_' + key + '\n\nMemory\nMEMORY_' + key;
    assert.equal(recipient().context, materials('write'));

    orders.push({ id: 'D1', memberId, groupId, goal: '撰稿', reason: '文案', acceptance: '刊发', after: [] });
    const task = { op: 'project.auto', projectId, groupId, plannerId, text: '编写说明', conversationId: chatId,
        requestId: crypto.randomUUID(), plannerRevision: roster[0].groups[0].plannerRevision };
    await assert.rejects(run(task));
    await run({ ...task, confirmPlanner: true, includeContext: true });
    assert.equal(recipient().context, materials('plan'));
    assert.match(recipient().instructions, /PLAN_RULE/);
    assert.match(recipient().instructions, /文案/);
    assert.doesNotMatch(JSON.stringify(last('start')), /EDITOR_RULE|CHAT_ONLY|SKILL_write|MEMORY_write/);
    const [proposal] = (await run({ op: 'project.list' })).projects.find(p => p.id === projectId).tasks;
    assert.equal(proposal.stage, 'pending');
    const approve = { op: 'project.approve', confirm: true, includeContext: true };
    await run({ ...approve, projectId, taskId: proposal.id, revision: proposal.revision });
    const [step] = last('batch.start').steps;
    assert.equal(step.memberId, memberId);
    assert.equal(step.context, materials('write'));
    assert.equal(step.instructions, 'EDITOR_RULE');
    assert.doesNotMatch(JSON.stringify(last('batch.start')), /PLAN_RULE|CHAT_ONLY|SKILL_plan|MEMORY_plan/);
    const manual = await run({ op: 'project.propose', ...sourceGroup, text: '复核', memberIds: [worker.memberId] });
    await run({ ...approve, projectId: source.projectId, taskId: manual.taskId });
    assert.equal(recipient().context, materials('plan'));
    assert.equal(recipient().instructions, 'PLAN_RULE');
    for (const file of ['projects', 'agents']) {
        assert.doesNotMatch(await saved(file), /CHAT_ONLY|SKILL_|MEMORY_/);
    }
});

test('reconfiguring a shared identity invalidates stale manual and automatic approvals before dispatch', async t => {
    const { api, open, calls } = await workspace(t);
    const { agentId } = await api({ op: 'agent.create', name: '审稿', engine: 'codex', instructions: '旧要求' });
    const { projectId, groupId } = await api({ op: 'project.create', name: '编辑部', assistant: { name: '本地助理' } });
    const { memberId } = await api({ op: 'project.add', projectId, groupId, agentId });
    const input = { projectId, groupId, text: '审稿' };
    const { taskId } = await api({ ...input, op: 'project.propose', memberIds: [memberId] });
    const plan = await api({ ...input, op: 'project.auto', requestId: crypto.randomUUID() });
    const [batch] = plan.projects[0].tasks;
    assert.equal(batch.steps[0].memberId, memberId);
    await api({ op: 'agent.configure', id: agentId, name: '审稿', instructions: '新要求', skills: ['审稿'] });
    const run = await open();
    const before = calls.length;
    const approve = { op: 'project.approve', projectId, confirm: true };
    await assert.rejects(run({ ...approve, taskId }), /方案/);
    await assert.rejects(run({ ...approve, taskId: batch.id, revision: batch.revision }), /方案/);
    assert.equal(calls.length, before);
    assert.deepEqual((await run({ op: 'project.list' })).projects[0].tasks.map(task => task.stage), ['pending', 'pending']);
});

test('unknown identities and engine changes are rejected, removal requires no references and no materials', async t => {
    const { api, bind } = await workspace(t);
    const { projectId, groupId } = await api({ op: 'project.create', name: '设计' });
    const unknown = 'chat/' + projectId + '/agent';
    await assert.rejects(api({ op: 'chat.create', name: '无效', agentId: unknown }));
    await assert.rejects(api({ op: 'project.add', name: '无效', projectId, groupId, agentId: unknown }));
    await assert.rejects(api({ op: 'agent.configure', id: unknown, name: '无效', instructions: '', skills: [] }));
    const { agentId: id, profiles } = await api({ op: 'agent.create', name: '审查', engine: 'dsh' });
    await assert.rejects(api({ op: 'agent.configure', id, name: '审查', engine: 'codex', instructions: '', skills: [] }));
    await assert.rejects(api({ op: 'chat.create', agentId: id, instructions: '越权修改' }));
    const add = { op: 'project.add', projectId, groupId, agentId: id };
    for (const overrides of [{ engine: 'codex' }, { skills: ['审稿'] }, { instructions: '越权修改' }]) {
        await assert.rejects(api({ ...add, ...overrides }));
    }
    await api({ op: 'agent.configure', id, instructions: '审查文案' });
    const stale = { agentId: id, profileRevision: profiles.find(p => p.id === id).revision };
    await assert.rejects(api({ ...add, ...stale }));
    await assert.rejects(api({ op: 'project.create', name: '过期项目', assistant: stale }));
    await assert.rejects(api({ op: 'project.group', projectId, parentId: groupId, name: '过期小组', ...stale }));
    const { chatId } = await api({ op: 'chat.create', agentId: id });
    const remove = { op: 'agent.remove', id };
    await assert.rejects(api(remove));
    await api({ op: 'chat.remove', id: chatId });
    await bind(id, 'review');
    await assert.rejects(api(remove));
    await api({ op: 'setBindings', role: id, skills: [] });
    await assert.rejects(api(remove));
    const { memories } = await api({ op: 'index' });
    await api({ op: 'deleteMemory', scope: id, id: memories[0].id });
    await api(remove);
    await assert.rejects(api({ op: 'chat.create', agentId: id }));
    await assert.rejects(api({ op: 'saveMemory', scope: id, text: '无效' }));
});
