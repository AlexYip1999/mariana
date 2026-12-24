import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from '../server.mjs';
import { createProjects } from '../projects.mjs';
import { createProgress } from '../progress.mjs';
import { openHost } from '../native.mjs';

async function fixture(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'Mariana 工作台 ')));
    const dataDir = path.join(home, 'hub');
    await mkdir(dataDir);
    let hub;
    t.after(async () => {
        await hub?.close();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
    });
    async function open() {
        await hub?.close();
        hub = await startHub({ port: 0, home, dataDir });
        const { url } = hub;
        const token = (await (await fetch(url)).text()).match(/<meta name="hub-token" content="([a-f0-9]+)">/)?.[1];
        assert.ok(token);
        return async (op, fields = {}, errorStatus = 400) => {
            const response = await fetch(url + '/api', {
                method: 'POST', signal: AbortSignal.timeout(5000),
                headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token },
                body: JSON.stringify({ op, ...fields }),
            });
            const reply = await response.json();
            if (!reply.ok) {
                assert.equal(response.status, errorStatus);
                throw new Error(reply.error);
            }
            return reply.data;
        };
    }
    return { open, dataDir, file: path.join(dataDir, 'projects.json'), observe: listener => hub.subscribe(listener) };
}

test('only committed completions are published locally, with no replay at startup or on list refresh', async t => {
    const { open, observe } = await fixture(t);
    const api = await open();
    const events = [];
    const receive = frame => { if (frame.finished) events.push(...frame.finished); };
    const detach = observe(receive);
    const { chatId } = await api('chat.create', { name: '离线会话' });
    const { projectId, groupId } = await api('project.create', { name: '离线项目' });
    const { memberId } = await api('project.add', { projectId, groupId, name: '成员' });
    const { taskId } = await api('project.propose', { projectId, groupId, memberIds: [memberId], text: '项目内容' });
    assert.equal(events.length, 0);
    const turn = await api('chat.send', { id: chatId, text: '消息内容' });
    await api('project.approve', { projectId, taskId });
    for (let i = 0; i < 60 && events.length < 2; i++) {
        await api('chat.list');
        await api('project.list');
        await delay(30);
    }
    await api('chat.list');
    await api('project.list');
    detach();
    assert.deepEqual(events.find(e => e.chatId), { id: turn.chats[0].messages.at(-1).id, chatId, stage: 'done' });
    assert.deepEqual(events.find(e => !e.chatId), { id: taskId, stage: 'done' });
    assert.equal(events.length, 2);
    const again = await open();
    const stop = observe(receive);
    await again('chat.list');
    await again('project.list');
    stop();
    assert.equal(events.length, 2);
});

test('legacy shared seats are identified before release, including the last seat after restart', async t => {
    const { open, file } = await fixture(t);
    const api = await open();
    const { agentId } = await api('agent.create', { name: '共享档案', engine: 'offline' });
    const { projectId, groupId } = await api('project.create', { name: '旧数据' });
    const { memberId } = await api('project.add', { projectId, groupId, agentId });
    const { taskId } = await api('project.propose', { projectId, groupId, memberIds: [memberId], text: '交付' });
    await api('project.approve', { projectId, taskId });
    for (let i = 0; i < 60 && (await api('project.list')).projects[0].tasks[0].stage !== 'done'; i++) await delay(30);
    const legacy = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(legacy.projects[0].tasks[0].steps[0].profileId, agentId);
    delete legacy.projects[0].tasks[0].steps[0].profileId;
    await writeFile(file, JSON.stringify(legacy));
    const again = await open();
    await again('project.leave', { projectId, groupId, memberId, confirm:true });
    const stored = (await (await open())('project.list')).projects[0];
    assert.ok(!stored.members.some(m => m.id === memberId));
    assert.equal(stored.tasks[0].steps[0].profileId, agentId);
});

test('project tree and ordered tasks use native execution and survive Hub restart independently of legacy teams', async t => {
    const { open, file } = await fixture(t);
    const api = await open();
    assert.deepEqual((await api('project.list')).projects, []);
    await assert.rejects(api('project.tick'));
    await api('start', { id: 'studio' });
    const created = await api('project.create', { name: '回放项目', assistant: { name: '制作人助理' } });
    const { projectId } = created;
    assert.equal(created.groupId, projectId);
    const assistantId = created.projects[0].groups[0].leadId;
    const { groupId } = await api('project.group', { name: '技术组', projectId, parentId: projectId, memberId: assistantId });
    const scope = { groupId, projectId };
    const dev = await api('project.add', { ...scope, name: '开发', engine: 'offline', instructions: '整理输入' });
    const sub = await api('project.group', { projectId, parentId: groupId, name: '回放组' });
    const qa = await api('project.add', { projectId, groupId: sub.groupId, name: '回放测试' });
    const text = '验证战斗回放\n对比每回合状态。';
    const memberIds = [dev.memberId, qa.memberId];
    const goals = ['整理逐回合输入', '核对重放状态'];
    const plan = await api('project.propose', { ...scope, text, memberIds, goals });
    const proposal = plan.projects[0].tasks[0];
    assert.equal(proposal.stage, 'pending');
    assert.equal(proposal.leadName, '制作人助理');
    assert.equal(proposal.groupId, groupId);
    assert.deepEqual(proposal.steps.map(s => s.memberId), memberIds);
    assert.deepEqual(proposal.steps.map(s => s.goal), goals);
    const changed = await api('project.lead', { ...scope, memberId: dev.memberId });
    assert.equal(changed.projects[0].groups[1].leadId, dev.memberId);
    assert.equal(changed.projects[0].tasks[0].leadName, '制作人助理');
    const approval = { projectId, taskId: plan.taskId, revision: proposal.revision };
    await assert.rejects(api('project.approve', { ...approval, revision: 'stale' }));
    const results = await Promise.allSettled([api('project.approve', approval), api('project.approve', approval)]);
    assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);

    // There is no project.list call here. Completion must persist after the user leaves the tab.
    const deadline = Date.now() + 5000;
    let completed;
    do {
        await delay(60);
        completed = JSON.parse(await readFile(file, 'utf8')).projects[0].tasks[0];
    } while (completed.stage === 'running' && Date.now() < deadline);
    assert.equal(completed.stage, 'done');
    assert.equal(completed.result, 'simulated:' + text);
    assert.deepEqual(completed.history.map(command => command.target), memberIds);
    assert.deepEqual(completed.steps.map(step => step.status), ['succeeded', 'succeeded']);
    await assert.rejects(api('project.cancel', approval));
    assert.deepEqual((await api('status', { id: 'studio' })).tasks, []);
    const reopened = await open();
    const loaded = await reopened('project.list');
    assert.deepEqual(loaded.projects[0].tasks, [completed]);
    assert.deepEqual(loaded.projects[0].groups, changed.projects[0].groups);
    await assert.rejects(reopened('project.approve', approval));
});

test('project membership, branch scope, role reuse and explicit external consent are checked by the Hub', async t => {
    const { open } = await fixture(t);
    const api = await open();
    await assert.rejects(api('project.create', { name: '  ' }));
    const { projectId } = await api('project.create', { name: 'A' });
    const parent = { projectId, parentId: projectId };
    const a = { projectId, groupId: (await api('project.group', { ...parent, name: 'A1' })).groupId };
    const b = { projectId, groupId: (await api('project.group', { ...parent, name: 'A2' })).groupId };
    await assert.rejects(api('project.add', { ...a, name: '未授权', engine: 'shell' }));
    const { memberId } = await api('project.add', { ...a, name: '编辑', engine: 'codex' });
    const propose = { text: '草稿', memberIds: [memberId] };
    await assert.rejects(api('project.propose', { ...b, ...propose }));
    await assert.rejects(api('project.lead', { ...b, memberId }));
    await assert.rejects(api('project.propose', { ...a, ...propose, text: 'x'.repeat(8193) }));
    await assert.rejects(api('project.propose', { ...a, ...propose, memberIds: [memberId, memberId] }));
    const reused = await api('project.add', { ...b, memberId });
    assert.equal(reused.projects[0].members.length, 1);
    assert.equal(reused.projects[0].groups[2].leadId, memberId);
    await assert.rejects(api('project.add', { ...b, memberId }));
    const other = await api('project.create', { name: 'B' });
    await assert.rejects(api('project.add', { projectId: other.projectId, groupId: other.groupId, memberId }));
    const plan = await api('project.propose', { ...b, ...propose });
    const action = { projectId, taskId: plan.taskId };
    await assert.rejects(api('project.approve', { ...action, confirm: 'true' }));
    const cancelled = await api('project.cancel', action);
    const task = cancelled.projects.find(p => p.id === projectId).tasks[0];
    assert.equal(task.stage, 'withdrawn');
    assert.equal(task.steps[0].status, 'cancelled');
    await assert.rejects(api('project.approve', action));
});

test('HTTP retries of offline plans and manual proposals never consume another task slot', async t => {
    const { open, file } = await fixture(t);
    const api = await open();
    const { projectId, groupId, projects } = await api('project.create', { name: '同名目标', assistant: { name: '负责人' } });
    const memberIds = [projects[0].groups[0].leadId];
    for (const op of ['project.auto', 'project.propose']) {
        const input = { projectId, groupId, text: '核对', requestId: randomUUID(),
            ...(op === 'project.propose' && { memberIds, goals: ['检查'] }) };
        const replies = await Promise.all([api(op, input), api(op, input), api(op, input)]);
        assert.equal(new Set(replies.map(r => r.taskId)).size, 1);
        assert.equal(replies.filter(r => r.replayed).length, 2);
        const change = op === 'project.auto' ? { text: '修改目标' } : { goals: ['修改分工'] };
        await assert.rejects(api(op, { ...input, ...change }, 409), /请求标识/);
        const second = await api(op, { ...input, requestId: randomUUID() });
        assert.notEqual(second.taskId, replies[0].taskId);
    }
    assert.equal(JSON.parse(await readFile(file, 'utf8')).projects[0].tasks.length, 4);
});

test('a full project can return the last delivery and archive only complete version chains', async t => {
    const { open, file } = await fixture(t);
    let api = await open();
    const { projectId, groupId } = await api('project.create', { name: '校样', assistant: { name: '编辑' } });
    const scope = { projectId, groupId };
    const order = { ...scope, requestId: randomUUID(), text: '审稿' };
    const proposal = await api('project.auto', order);
    const { id: taskId, revision } = proposal.projects[0].tasks[0];
    let result = await api('project.approve', { ...scope, taskId, revision });
    for (let i = 0; i < 50 && result.projects[0].tasks[0].stage === 'running'; i++) {
        await delay(10);
        result = await api('project.list');
    }
    const data = JSON.parse(await readFile(file, 'utf8'));
    const [task] = data.projects[0].tasks;
    assert.equal(task.stage, 'review');
    await assert.rejects(api('project.leave', { ...scope, memberId: task.steps[0].memberId, confirm: true }), /任务/);
    for (let i = 1; i < 256; i++) data.projects[0].tasks.push({ ...task, id: randomUUID(), stage: 'done' });
    await writeFile(file, JSON.stringify(data));
    api = await open();
    assert.equal((await api('project.auto', order)).taskId, taskId);
    const newGoal = { ...scope, requestId: randomUUID(), text: '新目标' };
    await assert.rejects(api('project.auto', newGoal), /256/);
    const rework = await api('project.review', { ...scope, taskId, decision: 'rework', feedback: '核对出处' });
    const newId = rework.taskId;
    assert.equal(rework.projects[0].tasks.length, 257);
    api = await open();
    await assert.rejects(api('project.archive', { ...scope, confirm: true }), /未结束/);
    const remaining = await api('project.archiveTasks', { ...scope, confirm: true });
    assert.deepEqual(remaining.projects[0].tasks.map(t => t.id), [newId, taskId]);
    assert.equal(remaining.archives[0].count, 255);
    const record = await api('project.archived', { id: remaining.archives[0].id });
    assert.equal(record.tasks.length, 255);
    assert.equal(record.tasks[0].result, task.result);
    await assert.rejects(api('project.archived', { id: '../wrong' }));
    await api('project.cancel', { ...scope, taskId: newId });
    const next = await api('project.auto', newGoal);
    assert.equal(next.projects[0].tasks.length, 3);
    await api('project.cancel', { ...scope, taskId: next.taskId });
    const archived = await api('project.archive', { ...scope, confirm: true });
    assert.equal(archived.projects.length, 0);
    api = await open();
    const listed = await api('project.list');
    assert.equal(listed.archives.length, 2);
    assert.equal(listed.projects.length, 0);
    const later = await api('project.archived', { id: listed.archives[0].id });
    assert.equal(later.tasks[1].parentId, taskId);
    assert.equal(later.tasks[2].result, task.result);
    assert.equal(later.tasks[2].reviewNote, '核对出处');
    const archivePath = path.join(path.dirname(file), 'archives', later.id, 'projects.json');
    await writeFile(archivePath, JSON.stringify({ ...later, groups: null }));
    await assert.rejects(api('project.archived', { id: later.id }), /归档不可用/);
    assert.equal((await api('project.archived', { id: listed.archives[1].id })).tasks.length, 255);
});

test('leaving one group preserves other seats and closed deliveries outlive the last Agent reference', async t => {
    const { open } = await fixture(t);
    let api = await open();
    const { agentId } = await api('agent.create', { name: '主编', instructions: 'PRIVATE_BRIEF' });
    const { projectId, groupId } = await api('project.create', { name: '编辑部', assistant: { agentId } });
    const scope = { projectId, groupId };
    const { memberId: other, projects } = await api('project.add', { ...scope, name: '同事' });
    const memberId = projects[0].groups[0].leadId;
    const sub = await api('project.group', { ...scope, parentId: groupId, name: '第二组', memberId });
    const leave = { ...scope, memberId, confirm: true };
    await assert.rejects(api('project.leave', { ...leave, successorId: randomUUID() }));
    const departed = await api('project.leave', { ...leave, successorId: other });
    assert.equal(departed.projects[0].groups[0].leadId, other);
    assert.equal(departed.projects[0].members.length, 2);
    await assert.rejects(api('agent.remove', { id: agentId }));
    const child = { ...leave, groupId: sub.groupId };
    const { taskId } = await api('project.propose', { ...child, memberIds: [memberId], text: '审稿' });
    await assert.rejects(api('project.leave', child), /任务/);
    let state = await api('project.approve', { ...scope, taskId });
    for (let i = 0; i < 50 && state.projects[0].tasks[0].stage === 'running'; i++) {
        await delay(10);
        state = await api('project.list');
    }
    assert.equal(state.projects[0].tasks[0].stage, 'done');
    const auto = await api('project.auto', { ...child, requestId: randomUUID(), text: '审稿' });
    await api('project.cancel', { ...child, taskId: auto.taskId });
    const left = await api('project.leave', child);
    assert.equal(left.projects[0].members.length, 1);
    assert.equal(left.projects[0].groups[1].leadId, null);
    await api('agent.remove', { id: agentId });
    api = await open();
    const [project] = (await api('project.list')).projects;
    assert.deepEqual(project.tasks.map(t => t.stage), ['withdrawn', 'done']);
    assert.equal(project.tasks[1].steps[0].name, '主编');
    assert.ok(project.tasks[1].result.includes('审稿'));
    await assert.rejects(api('project.propose', { ...child, memberIds: [memberId], text: '再次派工' }));
    await assert.rejects(api('project.archive', scope));
    const archive = await api('project.archive', { ...scope, confirm: true });
    assert.ok(!JSON.stringify(await api('project.archived', { id: archive.archives[0].id })).includes('PRIVATE_BRIEF'));
});

test('an interrupted run is never replayed and a changed member cannot silently execute a pending plan', async t => {
    const { dataDir, file } = await fixture(t);
    const calls = [];
    const host = { async call({ op, task }) {
        calls.push(op);
        if (op === 'dispatch') return { tasks: [{ id: task, step: 0, stage: 'running', result: '', history: [] }] };
    } };
    const open = () => createProjects({ dataDir, host, capabilities: { acp: false } });
    const run = open();
    const { projectId, groupId } = await run({ op: 'project.create', name: '测试', assistant: { name: '制作人' } });
    const { memberId } = await run({ op: 'project.add', projectId, groupId, name: '执行人' });
    const proposal = { op: 'project.propose', projectId, groupId, text: '写报告', memberIds: [memberId] };
    const pending = await run(proposal);
    const running = await run(proposal);
    await run({ op: 'project.approve', projectId, taskId: running.taskId });
    await assert.rejects(run({ op: 'project.leave', projectId, groupId, memberId, confirm: true }), /任务/);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.projects[0].members[1].instructions = 'changed';
    await writeFile(file, JSON.stringify(stored));
    const restart = open();
    const restored = await restart({ op: 'project.list' });
    const tasks = restored.projects[0].tasks;
    assert.equal(tasks[0].stage, 'failed');
    assert.equal(tasks[1].stage, 'pending');
    await assert.rejects(restart({ op: 'project.approve', projectId, taskId: pending.taskId }));
    assert.deepEqual(calls, ['plan', 'plan', 'start', 'dispatch']);
});

test('project admission reserves deliveries before dispatch, including plans and concurrent writes', async t => {
    const { dataDir, file } = await fixture(t);
    const calls = [];
    const receipt = '\u0001'.repeat(65535) + '!';
    const host = { async call({ op, task }) {
        calls.push(op);
        if (op === 'dispatch' || op === 'status') return { tasks: [{ id: task, step: 0,
            stage: op === 'dispatch' ? 'running' : 'done', result: op === 'dispatch' ? '' : receipt, history: [] }] };
    } };
    const open = () => createProjects({ dataDir, host, capabilities: { acp: true } });
    let run = open();
    const { projectId, groupId } = await run({ op: 'project.create', name: '容量', assistant: { name: '编辑' } });
    const scope = { projectId, groupId };
    const { memberId } = await run({ ...scope, op: 'project.add', name: '审核', engine: 'codex' });
    const other = await run({ ...scope, op: 'project.propose', memberIds: [memberId], text: '核对' });
    const manual = await run({ ...scope, op: 'project.propose', memberIds: [memberId], text: 'a'.repeat(8180) });
    const auto = await run({ ...scope, op: 'project.auto', requestId: randomUUID(), text: '写作' });
    const data = JSON.parse(await readFile(file, 'utf8'));
    const project = data.projects[0];
    const history = { ...project.tasks[1], id: randomUUID(), stage: 'done',
        steps: [{ ...project.tasks[1].steps[0], status: 'succeeded' }], result: 'x'.repeat(65536) };
    const available = 16 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(data)) - 900;
    const bytes = Buffer.byteLength(JSON.stringify(history)) + 1;
    for (let i = 0; i < Math.floor(available / bytes); ++i) project.tasks.push({ ...history, id: randomUUID() });
    // Fill the last few bytes using valid JSON escapes within the evidence limit.
    const extra = Math.floor((available % bytes) / 5);
    project.tasks.at(-1).result = '\u0001'.repeat(extra) + 'z'.repeat(65536 - extra);
    await writeFile(file, JSON.stringify(data));
    run = open();
    const approval = { ...scope, op: 'project.approve', confirm: true };
    await assert.rejects(run({ ...approval, taskId: manual.taskId }), /空间/);
    await assert.rejects(run({ ...approval, taskId: auto.taskId, revision: project.tasks[0].revision }), /空间/);
    const changed = await run({ ...scope, op: 'project.lead', memberId });
    await assert.rejects(run({ ...scope, op: 'project.auto', confirmPlanner: true, plannerId: memberId, text: '审核',
        requestId: randomUUID(), plannerRevision: changed.projects[0].groups[0].plannerRevision }), /空间/);
    assert.equal(calls.filter(op => ['dispatch', 'batch.start'].includes(op)).length, 0);
    assert.equal((await run({ op: 'project.list' })).projects[0].tasks[1].stage, 'pending');
    await run({ op: 'project.cancel', ...scope, taskId: manual.taskId });
    assert.equal((await open()({ op: 'project.list' })).projects[0].tasks[1].stage, 'withdrawn');

    // Restore the pending fixture with room for just one maximum-size delivery.
    project.tasks.splice(-9);
    await writeFile(file, JSON.stringify(data));
    run = open();
    await run({ ...approval, taskId: manual.taskId });
    await assert.rejects(run({ ...approval, taskId: other.taskId }), /空间/);
    assert.equal(calls.filter(op => op === 'dispatch').length, 1);
    await run({ op: 'project.tick' });
    const stored = (await open()({ op: 'project.list' })).projects[0].tasks;
    assert.equal(stored[1].stage, 'done');
    assert.equal(stored[1].result, receipt);
    assert.equal(stored[2].stage, 'pending');
    await run({ op: 'project.archiveTasks', ...scope, confirm: true });
    await run({ ...approval, taskId: other.taskId });
    assert.equal((await run({ op: 'project.list' })).projects[0].tasks[1].stage, 'done');
});

test('a failed batch admission retries only the pending state when rollback storage is blocked', async t => {
    const { dataDir, file } = await fixture(t);
    let starts = 0;
    const host = { async call({ op }) {
        assert.equal(op, 'batch.start');
        starts++;
        await rename(file, file + '.bak');
        await mkdir(file);
        throw new Error('team already running or four active teams reached');
    } };
    const run = createProjects({ dataDir, host, capabilities: {} });
    const { projectId, groupId } = await run({ op: 'project.create', name: '测试', assistant: { name: '编辑' } });
    const plan = await run({ op: 'project.auto', requestId: randomUUID(), projectId, groupId, text: '校对' });
    await assert.rejects(run({ op: 'project.approve', projectId, taskId: plan.taskId,
        revision: plan.projects[0].tasks[0].revision }), /保存/);
    assert.match((await run({ op: 'project.list' })).saveError, /保存/);
    await rm(file, { recursive: true });
    await rename(file + '.bak', file);
    await run({ op: 'project.tick' });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).projects[0].tasks[0].stage, 'pending');
    assert.equal(starts, 1);
});

test('two completions during a storage outage both free slots and retain their independent receipts', async t => {
    const { dataDir, file } = await fixture(t);
    const stopped = new Set();
    let first, dispatches = 0, checks = 0;
    const host = { async call({ op, task, id }) {
        if (op === 'stop') stopped.add(id);
        if (op === 'dispatch') { first ??= task; dispatches++; }
        if (op === 'status') checks++;
        const finished = op === 'status' && (task === first || checks > 2);
        return { tasks: [{ id: task, step: 0, stage: finished ? 'done' : 'running', result: finished ? task : '', history: [] }] };
    } };
    const run = createProjects({ dataDir, host, capabilities: {} });
    const { projectId, groupId } = await run({ op: 'project.create', name: '并发保存' });
    const { memberId } = await run({ op: 'project.add', projectId, groupId, name: '编辑' });
    for (const text of ['第一卷', '第二卷']) {
        const { taskId } = await run({ op: 'project.propose', projectId, groupId, memberIds: [memberId], text });
        await run({ op: 'project.approve', projectId, taskId });
    }
    await rename(file, file + '.bak');
    await mkdir(file);
    await assert.rejects(run({ op: 'project.tick' }), /保存/);
    assert.equal(stopped.size, 1);
    assert.match((await run({ op: 'project.list' })).saveError, /保存/);
    assert.equal(stopped.size, 2);
    await rm(file, { recursive: true });
    await rename(file + '.bak', file);
    await run({ op: 'project.tick' });
    const tasks = JSON.parse(await readFile(file, 'utf8')).projects[0].tasks;
    assert.ok(tasks.every(task => task.stage === 'done' && task.result === task.id));
    assert.equal(dispatches, 2);
    assert.equal(checks, 3);
});

test('a failed save retains the frozen rejected timeline and only notifies watchers after persistence', async t => {
    const { dataDir, file } = await fixture(t);
    let emit, target, dispatches = 0, stops = 0, reads = 0;
    const host = { onProgress(listener) { emit = listener; }, async call({ op, id, task }) {
        if (op === 'dispatch') {
            dispatches++;
            const command = task + '/1/step-1';
            for (const kind of ['started', 'reported']) emit({ id, command, target, event: { kind, agentId: '' } });
            return { tasks: [{ id: task, step: 0, stage: 'running', result: '', history: [] }] };
        }
        if (op === 'stop') stops++;
        if (op === 'status') {
            reads++;
            return { tasks: [{ id: task, step: 0, stage: 'rejected', result: '', history: [] }] };
        }
    } };
    const capabilities = { progress: true, orderProgress: true };
    const progress = createProgress(host, capabilities);
    const open = () => createProjects({ dataDir, host, capabilities, progress });
    const run = open();
    const { projectId, groupId } = await run({ op: 'project.create', name: '保存重试' });
    const scope = { projectId, groupId };
    target = (await run({ op: 'project.add', ...scope, name: '审核' })).memberId;
    const { taskId } = await run({ op: 'project.propose', ...scope, memberIds: [target], text: '核对' });
    await run({ op: 'project.approve', projectId, taskId });
    const frames = [];
    const stop = progress.subscribe(frame => frames.push(frame), true);
    // Block only the terminal write, using the fixture's own directory.
    await rename(file, file + '.bak');
    await mkdir(file);
    await assert.rejects(run({ op: 'project.tick' }));
    assert.equal(stops, 1);
    const snapshot = await run({ op: 'project.list' });
    assert.match(snapshot.saveError, /保存/);
    assert.equal(snapshot.projects[0].tasks[0].stage, 'running');
    assert.equal(frames.at(-1).progress.at(-1).kind, 'rejected');
    assert.ok(!frames.some(f => f.sync));
    await rm(file, { recursive: true });
    await rename(file + '.bak', file);
    await run({ op: 'project.tick' });
    stop();
    assert.deepEqual(frames.filter(f => f.sync), [{ sync: 'project', finished: [{ id: taskId, stage: 'rejected' }] }]);
    assert.equal(frames.filter(f => f.progress?.at(-1).kind === 'rejected').length, 1);
    const task = (await open()({ op: 'project.list' })).projects[0].tasks[0];
    assert.equal(task.stage, 'rejected');
    assert.equal(task.steps[0].status, 'rejected');
    assert.deepEqual(task.steps[0].progress.map(e => e.kind), ['started', 'reported', 'rejected']);
    assert.equal(dispatches, 1);
    assert.equal(reads, 1);
    assert.equal(stops, 1);
});

test('completed native project sessions release their slots and refused admission leaves a pending plan', async t => {
    const { open } = await fixture(t);
    const api = await open();
    const { teams } = await api('index');
    for (const id of ['extra-a', 'extra-b']) await api('save', { definition: { ...teams[0], id } });
    for (const id of ['extra-a', 'extra-b', 'studio', 'review']) await api('start', { id });
    const { projectId, groupId } = await api('project.create', { name: '项目' });
    const { memberId } = await api('project.add', { projectId, groupId, name: '执行' });
    const { taskId } = await api('project.propose', { projectId, groupId, memberIds: [memberId], text: '交付' });
    const approval = { projectId, taskId };
    await assert.rejects(api('project.approve', approval), /4 个/);
    assert.equal((await api('project.list')).projects[0].tasks[0].stage, 'pending');
    await api('stop', { id: 'extra-a' });
    let state = await api('project.approve', approval);
    for (let i = 0; i < 50 && state.projects[0].tasks[0].stage === 'running'; i++) {
        await delay(10);
        state = await api('project.list');
    }
    assert.equal(state.projects[0].tasks[0].stage, 'done');
    await api('start', { id: 'extra-a' });
});

test('goals are bounded, aligned with seats and included only in the corresponding native member instructions', async t => {
    const { dataDir, file } = await fixture(t);
    const executable = process.platform === 'win32' ? 'agent-hub-host.exe' : 'agent-hub-host';
    const native = openHost(process.env.MARIANA_HUB_HOST ||
        path.resolve(import.meta.dirname, '../../../build/vs2022/bin/Debug', executable));
    t.after(() => native.close());
    const starts = [];
    const host = { call(input) {
        if (input.op === 'start') starts.push(input.definition.steps.map(s => s.members[0].instructions));
        return native.call(input);
    } };
    const open = () => createProjects({ dataDir, host, capabilities: { acp: false } });
    const run = open();
    const { projectId, groupId } = await run({ op: 'project.create', name: '工作组' });
    const add = { op: 'project.add', projectId, groupId };
    const a = await run({ ...add, name: '编辑', instructions: '编写教程' });
    const b = await run({ ...add, name: '校对' });
    const long = await run({ ...add, name: '负责人', instructions: 'x'.repeat(8192) });
    const propose = { op: 'project.propose', projectId, groupId, text: '发布', memberIds: [a.memberId, b.memberId] };
    for (const goals of [null, ['x'], ['x', 'y', 'z'], [0, ''], ['字'.repeat(683), '']]) {
        await assert.rejects(run({ ...propose, goals }));
    }
    await assert.rejects(run({ ...propose, memberIds: [long.memberId], goals: ['额外要求'] }));
    const old = await run(propose);
    const scoped = await run({ ...propose, goals: ['  列出要点  ', '核对数据'] });
    const invalid = await run({ ...propose, goals: ['', 'x'.repeat(2048)] });
    const stored = JSON.parse(await readFile(file, 'utf8'));
    for (const step of stored.projects[0].tasks.find(task => task.id === old.taskId).steps) delete step.goal;
    const modified = stored.projects[0].tasks.find(task => task.id === invalid.taskId);
    modified.steps[0].goal = '变化的目标';
    await writeFile(file, JSON.stringify(stored));
    const restart = open();
    const approve = { op: 'project.approve', projectId };
    await assert.rejects(restart({ ...approve, taskId: invalid.taskId }));
    const result = await restart({ ...approve, taskId: scoped.taskId });
    assert.deepEqual(result.projects[0].tasks.find(task => task.id === scoped.taskId).steps
        .map(step => step.goal), ['列出要点', '核对数据']);
    await restart({ ...approve, taskId: old.taskId, revision: old.projects[0].tasks[0].revision });
    await restart({ op: 'project.tick' });
    assert.deepEqual(starts, [['编写教程\n\n本次工单目标\n列出要点', '本次工单目标\n核对数据'], ['编写教程', '']]);
});
