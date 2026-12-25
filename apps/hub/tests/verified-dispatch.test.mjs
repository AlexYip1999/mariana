import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, copyFile, rm, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createProjects } from '../projects.mjs';
import { openHost } from '../native.mjs';
import { createVerifierRegistry } from '../verifiers.mjs';
import { createService } from '../service.mjs';

// Run the real planner adapter, batch scheduler and connector with local scripts.
// No user credentials, tool installations or persistent workspace are inherited.
async function setup(t, text) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'Mariana verified ')));
    const env = process.env;
    let host;
    t.after(async () => {
        await host?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    for (const name of ['@agentclientprotocol/codex-acp', '@agentclientprotocol/claude-agent-acp']) {
        const dir = path.join(root, 'node_modules', name);
        await mkdir(dir, { recursive: true });
        await copyFile(new URL('./fixtures/verified-acp.mjs', import.meta.url), path.join(dir, 'index.mjs'));
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }));
    }
    try {
        process.env = { SystemRoot: env.SystemRoot, TEMP: root, TMP: root, MARIANA_ACP_ROOT: root, MARIANA_NODE: process.execPath };
        host = openHost(env.MARIANA_HUB_HOST || fileURLToPath(new URL('../../../build/vs2022/bin/Debug/agent-hub-host.exe', import.meta.url)));
    } finally { process.env = env; }
    const capabilities = await host.call({ op: 'capabilities' });
    const dataDir = path.join(root, 'data');
    await mkdir(dataDir);
    const verifiers = createVerifierRegistry();
    const open = () => createProjects({ host, capabilities, dataDir, verifiers, hasConversation: async () => true });
    let api = open();
    const { projectId, groupId } = await api({ op: 'project.create', name: 'Demo', assistant: { name: 'planner', engine: 'codex' } });
    const scope = { projectId, groupId };
    if (text.startsWith('program')) verifiers.register({
        id: 'invoice-rule', version: '1', projectIds: [text === 'program' ? projectId : randomUUID()],
        source: 'function verify(input) { return { passed: JSON.parse(input.payload).amount === 120 }; }',
    });
    const { projects } = await api({ op: 'project.add', ...scope, name: 'worker', engine: 'claude-code', skills: ['校对'] });
    const { leadId: plannerId, plannerRevision } = projects[0].groups[0];
    const consent = { confirmPlanner: true, plannerId, plannerRevision };
    const input = { op: 'project.auto', ...scope, conversationId: randomUUID(), requestId: randomUUID(), text, ...consent,
        schemaVersion: text === 'rework' ? 1 : 2 };
    const run = data => api({ ...scope, ...data });
    const poll = async () => {
        for (let i = 0; i < 300; i++) {
            const result = (await run({ op: 'project.list' })).projects[0].tasks[0];
            if (!['planning', 'running'].includes(result.stage)) return result;
            await wait(25);
        }
        assert.fail('Dispatch did not settle');
    };
    const approve = async task => {
        assert.equal(task.stage, 'pending', task.error);
        await run({ op: 'project.approve', taskId: task.id, confirm: true, revision: task.revision, requestId: randomUUID() });
        return poll();
    };
    const acceptNode = async (task, stepId) => {
        assert.equal(task.stage, 'waiting_human_review', task.error);
        const step = task.steps.find(item => item.id === stepId);
        assert.equal(step.status, 'waiting_review');
        assert.equal(step.verification.status, 'waiting');
        await run({ op: 'project.node_review', taskId: task.id, stepId, decision: 'accept', confirm: true,
            attemptId: step.attemptId, revision: task.revision, requestId: randomUUID() });
        return poll();
    };
    const workers = async () => (await readFile(path.join(root, 'calls.ndjson'), 'utf8')).trim()
        .split(/\r?\n/).map(line => JSON.parse(line)).filter(r => r.req.action !== 'plan');
    await run(input);
    return { run, input, capabilities, dataDir, consent, poll, approve, acceptNode, workers, host, root, plan: await poll(),
        reopen: () => { api = open(); return poll(); } };
}

const options = { skip: process.platform !== 'win32', timeout: 20000 };
test('program verifiers require project permission, explicit consent and a successful isolated process', options, async t => {
    const denied = await setup(t, 'program-denied');
    assert.equal(denied.plan.stage, 'failed');
    assert.equal((await denied.workers()).length, 0);
    const { plan, run, approve, workers, poll, reopen, dataDir, acceptNode } = await setup(t, 'program');
    assert.ok(plan.steps[0].verifier.hash);
    await assert.rejects(approve(plan), /隔离验收器/);
    assert.equal((await workers()).length, 0);
    const scope = { taskId: plan.id, confirm: true, revision: plan.revision, confirmVerifiers: true };
    const prev = process.env.MARIANA_NODE;
    try {
        process.env.MARIANA_NODE = path.join(dataDir, 'unavailable.exe');
        await run({ ...scope, op: 'project.approve' });
        const failed = await poll();
        assert.equal(failed.stage, 'verification_error', failed.error);
    } finally {
        if (prev === undefined) delete process.env.MARIANA_NODE;
        else process.env.MARIANA_NODE = prev;
    }
    const first = (await reopen()).steps[0];
    assert.equal(first.verification.status, 'error');
    const retry = { ...scope, op: 'project.recheck', stepId: first.id, attemptId: first.attemptId, requestId: randomUUID() };
    await run(retry);
    assert.equal((await run(retry)).replayed, true);
    const result = await acceptNode(await poll(), 'D2');
    assert.equal(result.stage, 'review', result.error);
    assert.equal(result.steps[0].attemptId, first.attemptId);
    assert.deepEqual((await workers()).map(c => c.req.order), ['D1','D2']);
});

test('workflow bypasses the external planner but not worker consent, manual review or lesson opt-in', options, async t => {
    const { plan, run, approve, acceptNode, poll, workers, root } = await setup(t, 'workflow-seed');
    await run({ op: 'project.organization', enabled: true });
    const first = await acceptNode(await approve(plan), 'D1');
    await run({ op: 'project.review', taskId: first.id, decision: 'accept' });
    const { workflowId } = await run({ op: 'project.workflow_save', taskId: first.id, revision: first.revision,
        confirm: true, currentId: null, name: '月报', tags: ['报表'], modules: [{
            id: 'D1', module: '收入', goal: '核对本期收入', acceptance: '提供本期总额', lesson: 'THIS_ROLE_ONLY',
        }] });
    for (const includeLessons of [false, true]) {
        await run({ op: 'project.auto', requestId: randomUUID(), text: '复核月报', schemaVersion: 2,
            workflow: { id: workflowId, mode: 'reuse', includeLessons } });
        const next = await poll();
        assert.equal(next.stage, 'pending');
        assert.deepEqual(next.observations, []);
        await assert.rejects(run({ op: 'project.approve', taskId: next.id, revision: next.revision }), /确认/);
        const waiting = await approve(next);
        assert.equal(waiting.stage, 'waiting_human_review');
        const last = (await workers()).at(-1);
        assert.equal(last.prompt.includes('THIS_ROLE_ONLY'), includeLessons);
        assert.doesNotMatch(last.prompt, /workflow-seed|SYNTHETIC_ONLY/);
        await acceptNode(waiting, 'D1');
        await run({ op: 'project.review', taskId: next.id, decision: 'accept' });
    }
    const calls = (await readFile(path.join(root, 'calls.ndjson'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(calls.filter(call => call.req.action === 'plan').length, 1);
    assert.equal((await workers()).length, 3);
});

test('V2 requires explicit inputs or an intentional ordering-only dependency', options, async t => {
    const { plan, workers } = await setup(t, 'missing-inputs');
    assert.equal(plan.stage, 'failed');
    assert.match(plan.error, /交接声明/);
    assert.equal((await workers()).length, 0);
});

test('unverified text cannot unlock downstream work, final acceptance or reuse', options, async t => {
    const { plan, approve, workers, run, reopen } = await setup(t, 'wrong-text');
    assert.equal(plan.steps[0].humanGate, true);
    const task = await approve(plan);
    const first = (await reopen()).steps[0];
    assert.equal(first.result, '2+2=5');
    assert.equal(first.verification.status, 'waiting');
    assert.equal(task.stage, 'waiting_human_review');
    await assert.rejects(run({ op: 'project.review', taskId: task.id, decision: 'accept' }));
    await run({ op: 'project.node_review', taskId: task.id, stepId: first.id, decision: 'reject',
        feedback: '结果应为 4', attemptId: first.attemptId, revision: task.revision });
    await run({ op: 'project.rework_partial', taskId: task.id, targetIds: ['D2'], feedback: '复核依赖' });
    assert.deepEqual((await reopen()).reworkScope, { reusedIds: [], rerunIds: ['D1', 'D2'] });
    assert.deepEqual((await workers()).map(call => call.req.order), ['D1']);
});

for (const scenario of ['verify', 'inconsistent', 'consistent', 'fields']) {
    test('real verified dependency flow · ' + scenario, options, async t => {
        const { plan, approve, workers, run, reopen, acceptNode } = await setup(t, scenario);
        let task = await approve(plan);
        assert.equal((await workers()).length, 1);
        if (scenario !== 'verify') task = await acceptNode(task, 'D1');
        const calls = await workers();
        assert.deepEqual(calls.map(c => c.req.order), scenario === 'verify' ? ['D1'] : ['D1','D2'], task.error);
        if (calls.length > 1) {
            assert.deepEqual(JSON.parse(calls[1].req.evidence.D1), { amount: 120 });
            assert.doesNotMatch(calls[1].prompt, /SYNTHETIC_ONLY|internalNote/);
        }
        if (scenario === 'fields' || scenario === 'consistent') {
            if (scenario === 'fields') task = await acceptNode(task, 'D2');
            else assert.equal(task.steps[1].verification.verifierId, 'monthly-report-consistency');
            assert.equal(task.stage, 'review', task.error);
            assert.equal(new Set(task.history.map(e => e.segment)).size, 2);
            assert.deepEqual(task.history.filter(event => ['succeeded','waiting_review'].includes(event.status))
                .map(event => event.id), ['D1','D2']);
            assert.equal(task.observations.length, 3);
            assert.equal(new Set(task.observations.map(o => o.attemptId)).size, 3);
            assert.ok(task.observations.every(o => o.usage === null && o.usageSource === 'unknown' && o.status !== 'running'));
        } else {
            assert.equal(task.stage, 'failed');
            assert.equal(task.steps[calls.length - 1].verification.status, 'failed');
            await assert.rejects(run({ op: 'project.review', taskId: task.id, decision: 'accept' }));
        }
        assert.equal((await reopen()).stage, task.stage);
    });
}

test('manual gate survives restart, consumes only one approval and resumes once', options, async t => {
    const { plan, approve, workers, run, reopen, poll, acceptNode } = await setup(t, 'human');
    const task = await approve(plan);
    assert.equal(task.stage, 'waiting_human_review', task.error);
    assert.equal((await workers()).length, 1);
    const gate = (await reopen()).steps[0];
    const review = { op: 'project.node_review', decision: 'accept', taskId: task.id, stepId: gate.id,
        attemptId: gate.attemptId, revision: task.revision, confirm: true, requestId: randomUUID() };
    await assert.rejects(run({ ...review, revision: 'outdated' }));
    await assert.rejects(run({ ...review, attemptId: randomUUID() }));
    await run(review);
    assert.equal((await run(review)).replayed, true);
    await assert.rejects(run({ ...review, requestId: randomUUID() }));
    const result = await acceptNode(await poll(), 'D2');
    assert.equal(result.stage, 'review', result.error);
    assert.deepEqual((await workers()).map(c => c.req.order), ['D1','D2']);
    assert.equal((await reopen()).steps[0].verification.verifierId, 'human');
});

test('four projects paused for review release the same host for a fifth offline conversation', options, async t => {
    const { input, host, dataDir, root, workers } = await setup(t, 'human-capacity');
    const ops = [];
    const service = await createService({ home: root, dataDir, host: { call(request) {
        ops.push(request.op);
        return host.call(request);
    } } });
    for (let i = 1; i < 4; i++) {
        const { projectId, groupId } = await service({ op: 'project.create', name: 'Demo' + i,
            assistant: { name: 'planner', engine: 'codex' } });
        const { projects } = await service({ op: 'project.add', projectId, groupId, name: 'worker', engine: 'claude-code' });
        const { leadId: plannerId, plannerRevision } = projects[0].groups[0];
        await service({ ...input, projectId, groupId, plannerId, plannerRevision,
            requestId: randomUUID(), conversationId: undefined });
    }
    async function waitAll(stage) {
        for (let i = 0; i < 300; i++) {
            const { projects } = await service({ op: 'project.list' });
            if (projects.every(p => p.tasks[0].stage === stage)) return projects;
            await wait(25);
        }
        assert.fail('Expected all projects to reach ' + stage);
    }
    for (const project of await waitAll('pending')) {
        const [task] = project.tasks;
        await service({ op: 'project.approve', projectId: project.id, taskId: task.id, confirm: true, revision: task.revision });
    }
    await waitAll('waiting_human_review');
    assert.equal(ops.filter(op => op === 'batch.stop').length, 4);
    assert.deepEqual((await workers()).map(c => c.req.order), ['D1','D1','D1','D1']);
    const { chatId } = await service({ op: 'chat.create', name: '第五个会话', engine: 'offline' });
    await service({ op: 'chat.send', id: chatId, requestId: randomUUID(), text: 'ping' });
    for (let i = 0; i < 200; i++) {
        const reply = (await service({ op: 'chat.list' })).chats[0].messages.at(-1);
        if (reply.status !== 'running') return assert.equal(reply.status, 'done');
        await wait(25);
    }
    assert.fail('The host did not finish the fifth conversation');
});

test('human rejection allows partial rework with the feedback and no downstream calls', options, async t => {
    const { plan, approve, workers, run, reopen } = await setup(t, 'human-reject');
    const task = await approve(plan);
    const feedback = '重新核对';
    await run({ op: 'project.node_review', taskId: task.id, stepId: 'D1', decision: 'reject', feedback,
        revision: task.revision, attemptId: task.steps[0].attemptId });
    assert.equal((await reopen()).stage, 'rejected');
    await run({ op: 'project.rework_partial', taskId: task.id, targetIds: ['D1'], feedback });
    assert.equal((await approve(await reopen())).stage, 'waiting_human_review');
    assert.deepEqual((await workers()).map(c => c.req.order), ['D1','D1']);
});

test('rollback invalidates downstream, root rework limit and confirmation ids survive restarts', options, async t => {
    const { plan, run, approve, workers, poll, reopen, acceptNode } = await setup(t, 'fields');
    const complete = async task => acceptNode(await acceptNode(await approve(task), 'D1'), 'D2');
    const original = await complete(plan);
    const rework = task => run({ op: 'project.rework_partial', taskId: task.id,
        requestId: randomUUID(), targetIds: ['D1'], feedback: '调整金额' });
    await rework(original);
    const child = await complete(await poll());
    await run({ op: 'project.rollback', taskId: child.id, targetIds: ['D1'], sourceTaskId: original.id });
    const rollback = await reopen();
    assert.deepEqual(rollback.reworkScope, { reusedIds: ['D1'], rerunIds: ['D2'] });
    const result = await acceptNode(await approve(rollback), 'D2');
    assert.equal(result.stage, 'review', result.error);
    assert.deepEqual((await workers()).map(c => c.req.order), ['D1','D2','D1','D2','D2']);
    await rework(result);
    const final = await complete(await poll());
    assert.equal((await reopen()).stage, 'review');
    await assert.rejects(rework(final), /两轮/);
    assert.equal((await workers()).length, 7);
});

test('an unavailable artifact store can be repaired without another execution', options, async t => {
    const { plan, run, workers, dataDir, poll } = await setup(t, 'large');
    const index = path.join(dataDir, 'artifacts', 'index.json');
    const initial = await readFile(index);
    await writeFile(index, 'invalid');
    await run({ op: 'project.approve', taskId: plan.id, confirm: true, revision: plan.revision });
    let paused;
    for (let i = 0; i < 150; i++) {
        paused = (await run({ op: 'project.list' })).projects[0].tasks[0];
        if (paused.error) break;
        await wait(25);
    }
    assert.equal(paused.stage, 'running');
    assert.match(paused.error, /等待保存/);
    assert.equal((await workers()).length, 1);
    await writeFile(index, initial);
    const delivered = await poll();
    assert.equal(delivered.stage, 'waiting_human_review', delivered.error);
    assert.equal(delivered.steps[0].attemptId, paused.steps[0].attemptId);
    assert.equal((await workers()).length, 1);
});

test('clarification can be withdrawn or answered and reloaded without breaking versions', options, async t => {
    const { plan, input, run, reopen, poll, consent, dataDir } = await setup(t, 'clarify');
    assert.equal(plan.stage, 'clarification_required');
    assert.deepEqual(plan.clarification.questions, ['Which month?']);
    await run({ op: 'project.cancel', taskId: plan.id });
    assert.equal((await reopen()).stage, 'withdrawn');
    await run({ ...input, requestId: randomUUID() });
    const parent = await poll();
    await run({ op: 'project.revise', taskId: parent.id, feedback: 'January', ...consent });
    const next = await poll();
    assert.equal(next.stage, 'pending', next.error);
    assert.equal((await reopen()).parentId, parent.id);
    assert.match(next.text, /January/);
    const file = path.join(dataDir, 'projects.json');
    const legacy = JSON.parse(await readFile(file, 'utf8'));
    legacy.projects[0].tasks.find(task => task.id === parent.id).stage = 'clarification_required';
    await writeFile(file, JSON.stringify(legacy));
    assert.equal((await reopen()).id, next.id);
    const migrated = (await run({ op: 'project.list' })).projects[0].tasks;
    assert.equal(migrated.find(task => task.id === parent.id).stage, 'withdrawn');
});

test('contract drafting and downstream execution require separate approvals', options, async t => {
    const { plan, approve, run, reopen, poll, workers, consent, acceptNode } = await setup(t, 'contract');
    const draft = await acceptNode(await approve(plan), 'D1');
    await run({ op: 'project.review', taskId: draft.id, decision: 'accept' });
    const frozen = await reopen();
    assert.equal(frozen.stage, 'contract_ready');
    const next = { op: 'project.continue', taskId: draft.id, ...consent, contractDigest: frozen.sharedContract.digest };
    await assert.rejects(run({ ...next, contractDigest: 'outdated' }));
    await run(next);
    const pending = await poll();
    assert.equal(pending.stage, 'pending', pending.error);
    assert.equal((await workers()).length, 1);
    const partial = await acceptNode(await approve(pending), 'D1');
    assert.equal((await acceptNode(partial, 'D2')).stage, 'review');
    const calls = await workers();
    assert.equal(calls.length, 3);
    assert.ok(calls.slice(1).every(c => c.req.contract === frozen.sharedContract.content));
});

test('parallel_contract cannot skip contract review', options, async t => {
    const { plan, workers } = await setup(t, 'parallel');
    assert.equal(plan.stage, 'failed');
    assert.equal((await workers()).length, 0);
});

test('artifact channel accepts exactly 1 MiB and refuses one extra byte', options, async t => {
    const exact = await setup(t, 'limit');
    const result = await exact.acceptNode(await exact.approve(exact.plan), 'D1');
    assert.equal(result.stage, 'review', result.error);
    const [step] = result.steps;
    assert.equal(step.artifactBytes, 1048576);
    assert.ok((await readFile(path.join(exact.dataDir, 'projects.json'))).length < 32000);
    const read = { op: 'project.artifact', taskId: result.id, stepId: step.id, artifactRef: step.artifactRef };
    assert.equal((await exact.run(read)).content.length, 1048576);
    const over = await setup(t, 'over');
    const refused = await over.approve(over.plan);
    assert.equal(refused.stage, 'failed');
    assert.equal(refused.steps[0].artifactRef, undefined);
});

test('large UTF-8 output travels in scoped chunks and stays outside project JSON', options, async t => {
    const { plan, approve, run, reopen, acceptNode } = await setup(t, 'large');
    const result = await acceptNode(await approve(plan), 'D1');
    assert.equal(result.stage, 'review', result.error);
    const step = (await reopen()).steps[0];
    assert.equal(step.artifactBytes, 36000);
    assert.ok(step.result.length <= 2048);
    const read = { op: 'project.artifact', taskId: result.id, stepId: step.id, artifactRef: step.artifactRef };
    await assert.rejects(run({ ...read, artifactRef: randomUUID() }));
    assert.equal((await run(read)).content, '月'.repeat(12000));
    await run({ op: 'project.review', taskId: result.id, decision: 'accept' });
    const { archiveId } = await run({ op: 'project.archive', confirm: true });
    await assert.rejects(run(read));
    assert.equal((await run({ ...read, archiveId })).content, '月'.repeat(12000));
});

test('partial rework replays safely, retains the conversation, and rollback reuses an exact historical receipt', options, async t => {
    const { plan, approve, input, run, capabilities, workers, poll, reopen } = await setup(t, 'rework');
    await assert.rejects(run({ ...input, schemaVersion: 2 }));
    await assert.rejects(run({ ...input, schemaVersion: 99, requestId: randomUUID() }));
    const first = await approve(plan);
    const feedback = 'CHANGE_AMOUNT_TO_777';
    const request = { op: 'project.rework_partial', taskId: first.id, feedback, targetIds: ['D2'], requestId: randomUUID() };
    await assert.rejects(run({ ...request, targetIds: ['D99'] }));
    const { taskId } = await run(request);
    const child = await reopen();
    assert.equal(child.id, taskId);
    assert.equal(child.conversationId, input.conversationId);
    assert.notEqual(child.planId, first.planId);
    assert.deepEqual(child.reworkScope, { reusedIds: ['D1'], rerunIds: ['D2'] });
    assert.equal((await run(request)).replayed, true);
    await assert.rejects(run({ ...request, feedback: 'other' }));
    const current = capabilities.verifiedBatch;
    delete capabilities.verifiedBatch;
    await assert.rejects(approve(child), /宿主/);
    assert.equal((await workers()).length, 2);
    capabilities.verifiedBatch = current;
    const result = await approve(child);
    assert.equal(result.stage, 'review', result.error);
    const calls = await workers();
    assert.deepEqual(calls.map(c => c.req.order), ['D1','D2','D2']);
    assert.ok(calls[2].prompt.includes(feedback));
    assert.ok(calls[2].prompt.includes('999'));
    assert.equal(JSON.parse(result.steps[1].result).amount, 777);
    await run({ op: 'project.rollback', taskId: result.id, targetIds: ['D2'], sourceTaskId: first.id });
    const restored = await approve(await poll());
    assert.equal(restored.stage, 'review', restored.error);
    assert.equal(restored.steps[1].attemptId, first.steps[1].attemptId);
    assert.equal(JSON.parse(restored.steps[1].result).amount, 999);
    assert.equal((await workers()).length, 3);
    assert.equal((await reopen()).id, restored.id);
});

test('storage failure retains a terminal receipt across restart, without a new worker request', options, async t => {
    const { plan, run, dataDir, workers, reopen } = await setup(t, 'large');
    await run({ op: 'project.approve', taskId: plan.id, confirm: true, revision: plan.revision });
    const file = path.join(dataDir, 'projects.json');
    await rename(file, file + '.saved');
    await mkdir(file);
    const journal = path.join(dataDir, 'project-recovery.json');
    let saved;
    for (let i = 0; i < 150 && !saved; i++) {
        await run({ op: 'project.tick' }).catch(() => {});
        saved = await readFile(journal, 'utf8').catch(() => null);
        await wait(25);
    }
    assert.ok(saved);
    assert.equal(JSON.parse(saved).data.projects[0].tasks[0].stage, 'waiting_human_review');
    await rm(file, { recursive: true });
    await rename(file + '.saved', file);
    const result = await reopen();
    assert.equal(result.stage, 'waiting_human_review');
    assert.equal((await workers()).length, 1);
    assert.equal((await reopen()).steps[0].artifactBytes, 36000);
    await assert.rejects(readFile(journal), { code: 'ENOENT' });
});

test('stale approval cannot resume a waiting gate after a skill change', options, async t => {
    const { plan, run, approve, workers, reopen } = await setup(t, 'human-stale');
    const task = await approve(plan);
    const gate = task.steps[0];
    await run({ op: 'project.skills', memberId: gate.memberId, skills: ['新技能'] });
    assert.ok((await reopen()).stale);
    await assert.rejects(run({ op: 'project.node_review', decision: 'accept', taskId: task.id, stepId: gate.id,
        attemptId: gate.attemptId, revision: task.revision, confirm: true, requestId: randomUUID() }), /变化/);
    await run({ op: 'project.cancel', taskId: task.id });
    assert.equal((await reopen()).stage, 'withdrawn');
    assert.equal((await workers()).length, 1);
});
