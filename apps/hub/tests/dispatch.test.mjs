import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from '../server.mjs';
import { createProjects } from '../projects.mjs';

async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-automatic-')));
    const dataDir = path.join(home, 'hub');
    let hub;
    let token;
    t.after(async () => {
        await hub?.close();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
    });
    async function restart() {
        await hub?.close();
        hub = await startHub({ port: 0, home, dataDir });
        token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1];
    }
    await restart();
    let projectId;
    async function api(op, fields = {}) {
        if (op === 'auto') fields = { requestId: crypto.randomUUID(), ...fields };
        const res = await fetch(hub.url + '/api', {
            method: 'POST', headers: { origin: hub.url, 'content-type': 'application/json', 'x-hub-token': token },
            body: JSON.stringify({ op: 'project.' + op, projectId, groupId: projectId, ...fields }),
        });
        const value = await res.json();
        if (!value.ok) throw new Error(value.error);
        return value.data;
    }
    const created = await api('create', { name: '战斗项目', assistant: { name: '项目助理' } });
    projectId = created.projectId;
    const groups = [];
    for (const [group, name, skills] of [['技术组', '开发工程师', ['功能开发', '编程']],
        ['内容组', '文案编辑', ['文案', '撰写']], ['验收组', '测试员', ['测试', '验收']]]) {
        const { groupId } = await api('group', { name: group, parentId: projectId });
        const { memberId } = await api('add', { name, groupId, skills });
        groups.push({ groupId, memberId });
    }
    const file = path.join(dataDir, 'projects.json');
    async function current(taskId) {
        return JSON.parse(await readFile(file, 'utf8')).projects[0].tasks.find(t => t.id === taskId);
    }
    async function completed(taskId) {
        const deadline = Date.now() + 5000;
        let task;
        do {
            task = await current(taskId);
            if (task.stage !== 'running') return task;
            await delay(50);
        } while (Date.now() < deadline);
        throw new Error('Batch did not complete');
    }
    return { api, groups, current, completed, restart };
}

test('automatic proposal, DAG events, fan-in, rework with new approval, review and persistent audit', async t => {
    const { api, groups, current, completed, restart } = await workspace(t);
    const text = '并行开发战斗回放功能和撰写回放说明，然后测试战斗回放';
    const { taskId } = await api('auto', { text });
    const pending = await current(taskId);
    assert.equal(pending.stage, 'pending');
    assert.deepEqual(pending.steps.map(s => s.memberId), groups.map(g => g.memberId));
    assert.deepEqual(pending.steps.map(s => s.after), [[], [], ['D1', 'D2']]);
    assert.ok(pending.steps.every(s => s.acceptance && s.reason && s.status === 'pending'));
    await assert.rejects(api('approve', { taskId, revision: 'wrong' }));
    await assert.rejects(api('approve', { taskId }));
    await assert.rejects(api('review', { taskId, decision: 'accept' }));
    assert.deepEqual((await current(taskId)).history, []);
    await restart();
    const approve = { taskId, revision: pending.revision };
    await api('approve', approve);
    await assert.rejects(api('approve', approve));
    const delivered = await completed(taskId);
    assert.equal(delivered.stage, 'review', JSON.stringify(delivered));
    assert.ok(delivered.steps.every(s => s.status === 'succeeded' && s.result.startsWith('simulated:')));
    const events = delivered.history.map(e => e.id + '/' + e.status);
    for (const id of ['D1', 'D2']) {
        assert.ok(events.indexOf(id + '/running') < events.indexOf(id + '/succeeded'));
        assert.ok(events.indexOf(id + '/succeeded') < events.indexOf('D3/running'));
    }
    assert.ok(delivered.events.some(e => e.type === 'review'));
    await assert.rejects(api('review', { taskId, decision: 'rework', feedback: ' ' }));
    const feedback = '补充回放边界测试';
    const reworked = await api('review', { taskId, decision: 'rework', feedback });
    const [second, original] = reworked.projects[0].tasks;
    assert.equal(original.stage, 'rejected');
    assert.equal(original.nextId, second.id);
    assert.equal(second.parentId, original.id);
    assert.equal(second.feedback, feedback);
    assert.equal(second.stage, 'pending');
    assert.equal(second.history.length, 0);
    assert.ok(second.steps.some(s => s.goal.includes('边界测试')));
    await assert.rejects(api('review', { taskId, decision: 'rework', feedback }));
    await api('approve', { taskId: second.id, revision: second.revision });
    assert.equal((await completed(second.id)).stage, 'review');
    await api('review', { taskId: second.id, decision: 'accept', feedback: '符合要求' });
    await restart();
    const [done, returned] = (await api('list')).projects[0].tasks;
    assert.equal(done.stage, 'done');
    assert.equal(done.events.at(-1).type, 'accepted');
    assert.equal(done.reviewNote, '符合要求');
    assert.deepEqual(returned.history, delivered.history);
});

test('restrict branch scope, round-trip skill declarations and supersede without dispatch', async t => {
    const { api, groups, current } = await workspace(t);
    const { groupId, memberId } = groups[1];
    const changed = await api('skills', { memberId, skills: ['审稿', '审稿'] });
    assert.deepEqual(changed.projects[0].members.find(m => m.id === memberId).skills, ['审稿']);
    await assert.rejects(api('skills', { memberId, skills: [''] }));
    const { taskId } = await api('auto', { groupId, text: '审稿', memberIds: [groups[0].memberId] });
    const task = await current(taskId);
    assert.ok(task.steps.every(step => step.groupId === groupId && step.memberId === memberId));
    const revised = await api('revise', { taskId, feedback: '强调术语一致性' });
    assert.equal((await current(taskId)).stage, 'withdrawn');
    await assert.rejects(api('approve', { taskId, revision: task.revision }));
    await api('cancel', { taskId: revised.taskId });
    assert.equal((await current(revised.taskId)).stage, 'withdrawn');
});

test('full-length rework survives restart and reaches an eight-order batch without adding a ninth', async t => {
    const { api, current, completed, restart } = await workspace(t);
    const { taskId } = await api('auto', { text: Array(8).fill('测试回放').join('然后') });
    await api('approve', { taskId, revision: (await current(taskId)).revision });
    assert.equal((await completed(taskId)).stage, 'review');
    const feedback = '修改' + '核'.repeat(680) + '!!';
    assert.equal(Buffer.byteLength(feedback), 2048);
    await assert.rejects(api('review', { taskId, decision: 'rework', feedback: feedback + '!' }), /2048/);
    const update = await api('review', { taskId, decision: 'rework', feedback });
    const pending = await current(update.taskId);
    assert.equal(pending.steps.length, 8);
    assert.equal(pending.feedback, feedback);
    await restart();
    await api('approve', { taskId: pending.id, revision: pending.revision });
    const delivered = await completed(pending.id);
    assert.equal(delivered.stage, 'review', delivered.error);
    assert.ok(delivered.steps.every(s => s.status === 'succeeded' && s.acceptance.includes(feedback)));
    await api('review', { taskId: pending.id, decision: 'accept' });
    assert.equal((await current(pending.id)).stage, 'done');
});

test('ability changes invalidate affected proposals, not unrelated approvals or historical results', async t => {
    const { api, current, groups, completed, restart } = await workspace(t);
    const [dev, writer, qa] = groups;
    const text = '声学建模';
    const visible = async id => (await api('list')).projects[0].tasks.find(t => t.id === id);
    await api('skills', { memberId: dev.memberId, skills: [text] });
    const first = await current((await api('auto', { text })).taskId);
    assert.equal(first.steps[0].memberId, dev.memberId);
    await api('skills', { memberId: qa.memberId, skills: ['校对'] });
    assert.equal((await visible(first.id)).stale, undefined);
    await api('approve', { taskId: first.id, revision: first.revision });
    assert.equal((await completed(first.id)).stage, 'review');
    await api('review', { taskId: first.id, decision: 'accept' });
    const history = await current(first.id);
    const old = await current((await api('auto', { text })).taskId);
    await api('skills', { memberId: dev.memberId, skills: ['编程'] });
    await api('skills', { memberId: writer.memberId, skills: [text] });
    await restart();
    await assert.rejects(api('approve', { taskId: old.id, revision: old.revision }), /方案|能力/);
    assert.equal((await current(old.id)).stage, 'pending');
    assert.equal((await visible(old.id)).stale, true);
    assert.equal((await current(old.id)).stale, undefined);
    const next = await api('revise', { taskId: old.id, feedback: '请重新核对岗位能力' });
    const updated = await current(next.taskId);
    assert.equal(updated.steps[0].memberId, writer.memberId);
    assert.equal((await visible(updated.id)).stale, undefined);
    assert.match(updated.steps[0].reason, /声学建模/);
    await api('approve', { taskId: updated.id, revision: updated.revision });
    assert.equal((await completed(updated.id)).stage, 'review');
    await restart();
    const { projects } = await api('list');
    assert.deepEqual(projects[0].tasks.find(t => t.id === first.id), history);
});

test('a delayed external proposal cannot bind a changed qualification to the previous reason', async t => {
    const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-planner-roster-')));
    t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
    const calls = [];
    const host = { async call({ op, task }) {
        calls.push(op);
        if (op !== 'status') return {};
        const steps = [{ id: 'D1', memberId, groupId, goal: '音频处理', acceptance: '给出报告',
            after: [], reason: '具备声学能力' }];
        return { tasks: [{ id: task, stage: 'done', result: JSON.stringify({ steps }) }] };
    } };
    const run = createProjects({ dataDir, host, capabilities: { acp: true } });
    const { projectId, groupId, projects } = await run({ op: 'project.create', name: '演练',
        assistant: { name: '助理', engine: 'codex' } });
    const { memberId, projects: latest } = await run({ op: 'project.add', projectId, groupId, name: '岗位', skills: ['声学'] });
    await run({ op: 'project.auto', projectId, groupId, text: '音频处理',
        requestId: crypto.randomUUID(), plannerRevision: latest[0].groups[0].plannerRevision,
        plannerId: projects[0].groups[0].leadId, confirmPlanner: true });
    await run({ op: 'project.skills', projectId, memberId, skills: ['文案'] });
    const [task] = (await run({ op: 'project.list' })).projects[0].tasks;
    assert.equal(task.stage, 'failed');
    assert.match(task.error, /能力已变化/);
    assert.deepEqual(calls, ['start', 'dispatch', 'status', 'stop']);
});

test('capacity does not consume approval and a restarted Hub never replays interrupted planning or work', async t => {
    const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-recovery-')));
    t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
    const calls = [];
    let busy = true;
    const host = { async call({ op, steps }) {
        calls.push(op);
        if (op !== 'batch.start') return {};
        if (busy) throw new Error('team already running or four active teams reached');
        return {
            stage: 'running', events: [{ id: 'D1', status: 'running' }],
            steps: steps.map(({ id }, i) => ({ id, status: i === 0 ? 'running' : 'pending' })),
        };
    } };
    const open = () => createProjects({ dataDir, host, capabilities: { acp: true } });
    const run = open();
    const scope = await run({ op: 'project.create', name: '本地项目', assistant: { name: '助理' } });
    const { projectId, groupId } = scope;
    const proposal = await run({ op: 'project.auto', requestId: crypto.randomUUID(), projectId, groupId, text: '先开发功能，然后测试' });
    const { id: taskId, revision } = proposal.projects[0].tasks[0];
    const approval = { op: 'project.approve', projectId, taskId, revision };
    await assert.rejects(run(approval), /4 个会话/);
    const pending = (await run({ op: 'project.list' })).projects[0].tasks[0];
    assert.equal(pending.stage, 'pending');
    assert.ok(!pending.events.some(event => event.type === 'approved'));
    busy = false;
    await run(approval);
    const external = await run({ op: 'project.create', name: '外部项目', assistant: { name: '助理', engine: 'codex' } });
    const externalPlan = { op: 'project.auto', projectId: external.projectId, groupId: external.groupId,
        requestId: crypto.randomUUID(), plannerRevision: external.projects[0].groups[0].plannerRevision,
        text: '整理需求', confirmPlanner: true, plannerId: external.projects[0].groups[0].leadId };
    const sent = await run(externalPlan);
    for (let i = 0; i < 2; i++) {
        const recovered = await open()(externalPlan);
        assert.equal(recovered.taskId, sent.taskId);
        assert.equal(recovered.replayed, true);
        const [planning, working] = recovered.projects.map(p => p.tasks[0]);
        for (const interrupted of [planning, working]) {
            assert.equal(interrupted.stage, 'failed');
            assert.equal(interrupted.events.filter(event => event.type === 'failed').length, 1);
        }
        assert.deepEqual(working.steps.map(s => s.status), ['failed', 'cancelled']);
    }
    assert.deepEqual(calls, ['batch.start', 'batch.start', 'start', 'dispatch']);
});
