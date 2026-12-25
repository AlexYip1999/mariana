import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createProjects } from '../projects.mjs';
import { openHost } from '../native.mjs';

async function fixture(context) {
    const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-workflows-')));
    const native = openHost(process.env.MARIANA_HUB_HOST ||
        fileURLToPath(new URL('../../../build/vs2022/bin/Debug/agent-hub-host.exe', import.meta.url)));
    context.after(async () => {
        await native.close();
        await rm(dataDir, {recursive: true, force: true, maxRetries: 3});
    });
    const capabilities = await native.call({ op: 'capabilities' });
    const sent = [];
    const host = { call(request) {
        if (request.op === 'batch.start' || request.op === 'dispatch') sent.push(structuredClone(request));
        return native.call(request);
    } };
    const start = () => createProjects({ dataDir, capabilities, host, hasConversation: async () => true });
    let api = start();
    const { projectId, groupId } = await api({ op: 'project.create', name: '测试项目', assistant: {name: '主管'} });
    const run = (action, input = {}) => api({ op: 'project.' + action, projectId, groupId, ...input });
    await run('organization', { enabled: true });
    for (const name of ['前端','后端','测试']) await run('add', { name, skills: [name] });
    const current = async () => (await run('list')).projects.find(item => item.id === projectId);
    const latest = async () => {
        for (let count = 0; count < 300; count++) {
            const task = (await current()).tasks[0];
            if (task.stage !== 'running') return task;
            await wait(20);
        }
        assert.fail('execution timeout');
    };
    const plan = async (text, workflow, extra = {}) => {
        await run('auto', {schemaVersion: 2, text, workflow, conversationId: randomUUID(), requestId: randomUUID(), ...extra});
        return latest();
    };
    const finish = async task => {
        const target = { taskId: task.id, revision: task.revision };
        await run('approve', target);
        let pending = await latest();
        while (pending.stage === 'waiting_human_review') {
            const step = pending.steps.find(item => item.status === 'waiting_review');
            await run('node_review', { ...target, stepId: step.id, attemptId: step.attemptId, decision: 'accept' });
            pending = await latest();
        }
        assert.equal(pending.stage, 'review', pending.error);
        await run('review', { ...target, decision: 'accept' });
        return latest();
    };
    const save = async (task, name = '领奖', currentId = null) => {
        const result = await run('workflow_save', { taskId: task.id, revision: task.revision, confirm: true,
            name, currentId, tags: ['奖励'], modules: task.steps.map(step => ({
                id: step.id, module: step.name + '模块', goal: '按本期目标实现' + step.name,
                acceptance: '检查' + step.name + '行为', lesson: step.id === 'D1' ? 'ONLY_FIRST' : '',
            })) });
        return result.workflowId;
    };
    return { sent, run, current, plan, finish, save, restart: () => { api = start(); } };
}

const goal = '并行前端领奖和后端发放然后测试领取';

test('a verified workflow survives restart, new chat and archive without carrying over private inputs or receipts', async context => {
    const { sent, plan, finish, current, run, restart, save } = await fixture(context);
    const first = await plan(goal);
    await assert.rejects(save(first), /已验收/);
    const done = await finish(first);
    assert.ok(done.canLearn);
    const id = await save(done);
    await assert.rejects(save(done), /已经保存/);
    const stored = JSON.stringify((await current()).workflows);
    assert.ok(!stored.includes(first.conversationId) && !stored.includes(goal) && !stored.includes('simulated:'));
    await run('archiveTasks', {confirm: true});
    restart();
    const count = sent.length;
    const conversationId = randomUUID();
    const requestId = randomUUID();
    const workflow = { mode: 'reuse', id, includeLessons: true };
    const next = await plan('新一期奖励', workflow, {conversationId, requestId});
    assert.equal(sent.length, count);
    assert.equal(next.stage, 'pending');
    assert.equal(next.conversationId, conversationId);
    assert.notEqual(next.rootTaskId, first.rootTaskId);
    assert.deepEqual(next.observations, []);
    assert.ok(next.steps.every(step => !step.attemptId && !step.verification && !step.result));
    assert.equal((await plan('新一期奖励', workflow, {conversationId, requestId})).id, next.id);
    await assert.rejects(plan('新一期奖励', {...workflow, includeLessons:false}, {conversationId, requestId}));
    const result = await finish(next);
    assert.equal(result.stage, 'done');
    const calls = sent.slice(count);
    assert.equal(calls.length, 2);
    assert.match(calls[0].steps[0].instructions, /ONLY_FIRST/);
    assert.doesNotMatch(JSON.stringify([calls[0].steps[1], calls[1]]), /ONLY_FIRST/);
    assert.deepEqual(Object.keys(calls[1].steps[0].evidence), ['D1','D2']);
    assert.doesNotMatch(JSON.stringify(calls), /并行前端领奖/);
    assert.equal((await plan('不附经验', {mode:'reuse', id})).steps[0].lesson, undefined);
});

test('derivation is a draft, activation invalidates old approvals and rollback preserves the prior version', async context => {
    const { sent, plan, finish, run, current, restart, save } = await fixture(context);
    const id = await save(await finish(await plan(goal)));
    const derived = await plan('七日奖励', { mode:'derive', id, goals:['实现七日面板','计算累计天数','测试七日边界'] });
    assert.equal(derived.steps[0].goal, '实现七日面板');
    assert.deepEqual(derived.steps[2].after, ['D1','D2']);
    assert.equal((await current()).workflows.length, 1);
    const done = await finish(derived);
    const pending = await plan('旧版待批', {mode:'reuse', id});
    await assert.rejects(save(done, '领奖', null), /版本已变化/);
    const second = await save(done, '领奖', id);
    restart();
    const state = await current();
    assert.deepEqual(state.workflows.map(flow => [flow.version, flow.active]), [[2,true],[1,false]]);
    assert.deepEqual(state.workflows[0].parents, [id]);
    assert.ok(state.tasks[0].stale);
    const count = sent.length;
    await assert.rejects(finish(pending), /工作流/);
    await assert.rejects(plan('无效', {mode:'reuse', id}), /停用/);
    assert.equal(sent.length, count);
    await run('workflow_state', {workflowId:id, currentId:second, active:true, confirm:true});
    await assert.rejects(finish(pending), /工作流/);
    await assert.rejects(run('workflow_state', {workflowId:id, currentId:second, active:true, confirm:true}));
    assert.equal((await plan('回退', {mode:'reuse', id})).steps[0].goal, '按本期目标实现前端');
});

test('recompose across two workflows checks scope, dependencies and changed qualifications before dispatch', async context => {
    const { sent, plan, finish, run, current, save } = await fixture(context);
    const original = await finish(await plan(goal));
    const id = await save(original);
    const other = await save(await finish(await plan('只需测试功能')), '专项检查');
    const nodes = [{workflowId:id,stepId:'D2',after:[]},{workflowId:other,stepId:'D1',after:['D1']}];
    const choice = { mode:'compose', nodes };
    const count = sent.length;
    const pending = await plan('核对服务', choice);
    assert.deepEqual(pending.steps.map(step => step.name), ['后端','测试']);
    assert.deepEqual(pending.steps[1].inputs[0].fields, ['publicD1']);
    await assert.rejects(plan('非法', {mode:'compose', nodes:[nodes[1]]}), /依赖/);
    const branch = await run('group', {parentId:pending.groupId, name:'其他工作组'});
    await assert.rejects(plan('越组', choice, {groupId:branch.groupId}), /当前项目/);
    const foreign = await run('create', {name:'其他项目'});
    const scope = {projectId:foreign.projectId,groupId:foreign.groupId};
    await run('organization', {...scope, enabled:true});
    await assert.rejects(plan('越项目', choice, scope), /当前项目/);
    await run('skills', {memberId:pending.steps[0].memberId,skills:['变化']});
    assert.equal((await current()).workflows.find(flow => flow.id === id).stale, true);
    await assert.rejects(finish(pending), /工作流/);
    assert.equal(sent.length, count);
});
