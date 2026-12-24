// Opt-in integration check. Never load the user's Hub directory or terminal Skills.
// This script uses the engines' actual logins and may incur model charges.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';

const [consent, mode, ...specs] = process.argv.slice(2);
const hierarchy = mode === 'autonomous' || mode === 'subteam' || mode === 'subteam-chat';
const engines = specs.map(spec => hierarchy ? spec.split('=')[0] : spec);
const native = mode === 'native' || mode === 'native-chat';
const personal = mode === 'chat' || mode === 'native-chat' || mode === 'subteam-chat';
if (consent !== '--confirm' || (!hierarchy && !['chat', 'team', 'plan', 'native', 'native-chat'].includes(mode)) ||
    engines.length < (hierarchy ? 3 : personal ? 1 : 2) || engines.length > 3 ||
    !engines.every(e => ['codex', 'claude-code', 'dsh'].includes(e))) {
    console.error('Real model calls. Usage: node apps/hub/check-live.mjs --confirm chat|team|plan|native|native-chat codex [claude-code] [dsh]');
    console.error('Or --confirm subteam|subteam-chat leafEngine=model middleEngine=model leadEngine=model');
    console.error('Or --confirm autonomous redEngine=model blueEngine=model supervisorEngine=model');
    process.exit(2);
}

const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mariana-live-')));
let hub;
let token;
async function api(op, fields = {}) {
    const response = await fetch(hub.url + '/api', {
        method: 'POST',
        headers: { origin: hub.url, 'x-hub-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ ...fields, op }),
    });
    const value = await response.json();
    if (!value.ok) throw new Error(op + ' failed (HTTP ' + response.status + ')');
    return value.data;
}
async function waitFor(read, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const value = await read();
        if (value) return value;
        await delay(650);
    }
    throw new Error('No terminal state before deadline');
}
async function bind(scope, i) {
    const skill = 'math-' + i;
    const dir = path.join(home, '.agents', 'skills', skill);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), 'For this exercise the multiplication factor is ' + (i + 2) + '.');
    await api('setBindings', { role: scope, skills: [skill] });
    await api('saveMemory', { scope, text: 'For this exercise the addition offset is ' + (i + 3) + '.' });
}
const instructions = 'For arithmetic requests, add the offset in Memory to the input, then multiply the sum by the factor in Skill. Put only decimal digits in evidence.';
function verifyNativeProgress(row) {
    const expected = new Set(row.children.map(id => 'native/' + id));
    assert.deepEqual(new Set(row.progress.map(e => e.agentId).filter(Boolean)), expected);
    for (const id of expected) {
        assert.deepEqual(row.progress.filter(e => e.agentId === id).map(e => e.kind), ['assigned', 'started', 'reported']);
    }
    assert.deepEqual(row.progress.filter(e => e.agentId === '').map(e => e.kind), ['started', 'reported']);
}

async function chat(engine, i) {
    const config = { name: 'Arithmetic', instructions, engine };
    const agentId = native ? (await api('agent.create', { ...config, nativeTeam: true })).agentId : undefined;
    const { chatId: id, capabilities } = await api('chat.create', agentId ? { agentId } : config);
    await bind(agentId ?? 'chat/' + id + '/agent', i);
    const answer = (2 + i + 3) * (i + 2);
    for (const [text, expected, includeContext] of [
        ['Arithmetic request. Apply the two operations to 2.', answer, true],
        ['History check only. What was your previous numerical answer plus one? Do not apply the arithmetic procedure. Return digits only.', answer + 1, false],
    ]) {
        if (native && !includeContext) break;
        await api('chat.send', { id, text, confirm: true, confirmNativeTeam: native, includeContext });
        const reply = await waitFor(async () => {
            const msg = (await api('chat.list')).chats.find(c => c.id === id).messages.at(-1);
            return msg.status !== 'running' && msg;
        }, 150000);
        const label = engine + (includeContext ? ' skill + memory' : ' history');
        console.log(label, reply.status, reply.text.trim() === String(expected) ? 'verified' : 'unverified');
        if (native) {
            console.log(engine, reply.status === 'failed' ? reply.text : reply.children);
            assert.equal(new Set(reply.children).size, 2);
            if (capabilities.nativeProgress) verifyNativeProgress(reply);
        }
        assert.ok(reply.status === 'done' && reply.text.trim() === String(expected), label);
    }
}

// Use different private operands on each level. Only the immediate child's
// report can supply the next input. Validate all three profiles before any send.
async function subteam() {
    const ids = [];
    const names = ['Analyst', 'Editor', 'Supervisor'];
    let answer = 2;
    for (const [i, engine] of engines.entries()) {
        const model = specs[i].slice(engine.length + 1);
        assert.ok(model, 'Specify each engine=model explicitly, leaf first');
        const read = i === 0 ? 'Use 2 as your input.' :
            'Your input is the decimal number returned by your immediate subordinate in reports[0].report.';
        const output = i === 2 ? 'Put only decimal digits in the required JSON evidence string.' :
            'Return only decimal digits as your plain text report.';
        const { agentId } = await api('agent.create', {
            name: names[i], engine, model, ...(i && { subteam: [ids.at(-1)] }),
            instructions: read + ' Add the offset in your own Memory to your input, then multiply the sum by ' +
                'the factor in your own Skill. ' + output,
        });
        await bind(agentId, i);
        ids.push(agentId);
        answer = (answer + i + 3) * (i + 2);
    }
    const agentId = ids[2];
    const { chatId: conversationId, chats } = await api('chat.create', { agentId });
    const index = await api('index');
    assert.ok(index.capabilities.subteams);
    const confirm = { confirm: true, confirmDelegation: true, includeContext: true, contextRevision: index.contextRevision };
    const text = 'Supervisor completes the arithmetic exercise starting at 2. Each level performs its assigned operation once.';
    let delivery;
    if (personal) {
        await api('chat.send', { ...confirm, id: conversationId, agentRevision: chats[0].agentRevision, text });
        delivery = await waitFor(async () => {
            const reply = (await api('chat.list')).chats[0].messages.at(-1);
            return reply.status !== 'running' && reply;
        }, 390000);
        assert.equal(delivery.status, 'done', delivery.status === 'failed' ? delivery.text : undefined);
        assert.ok(delivery.text.trim() === String(answer), 'Incorrect answer');
    } else {
        const { projectId, groupId } = await api('project.create', { name: 'Nested team',
            assistant: { name: 'Coordinator', engine: 'offline' } });
        const { memberId } = await api('project.add', { projectId, groupId, agentId });
        const planned = await api('project.auto', { requestId: crypto.randomUUID(), projectId, groupId, conversationId, text });
        const plan = planned.projects[0].tasks[0];
        assert.equal(plan.stage, 'pending');
        assert.deepEqual(plan.steps.map(s => s.memberId), [memberId]);
        assert.deepEqual(plan.steps[0].delegation.members.map(m => m.agentId), [ids[1], ids[0]]);
        const task = { projectId, taskId: plan.id, conversationId };
        await api('project.approve', { ...task, ...confirm, revision: plan.revision });
        const report = await waitFor(async () => {
            const current = (await api('project.list')).projects[0].tasks[0];
            return current.stage !== 'running' && current;
        }, 390000);
        assert.equal(report.stage, 'review', report.error);
        delivery = report.steps[0];
        assert.equal(delivery.status, 'succeeded');
        assert.deepEqual(delivery.delegated, ids.slice(0, 2));
        assert.ok(delivery.result.trim() === String(answer), 'Incorrect handoff');
        const accepted = await api('project.review', { ...task, decision: 'accept', feedback: 'Hierarchy verified.' });
        assert.equal(accepted.projects[0].tasks[0].stage, 'done');
    }
    assert.deepEqual(delivery.delegated, ids.slice(0, 2));
    console.log(mode, 'verified', specs.join(' -> '), 'result', answer, 'completed descendants', delivery.delegated.length);
}

// A synthetic defect in the red specialist's first report forces a bounded
// review. The supervisor must choose the producers and dependencies itself.
async function autonomousTeam() {
    const models = specs.map((spec, i) => spec.slice(engines[i].length + 1));
    assert.ok(models.every(Boolean), 'Use three engine=model arguments, supervisor last');
    const add = async (name, i, skills, instructions, extra = {}) => (await api('agent.create', {
        name, engine: engines[i], model: models[i], skills, instructions, ...extra,
    })).agentId;
    const red = await add('Alpha', 0, ['red score'], 'Synthetic two-pass score exercise. For the first draft ' +
        'always give the deliberately mistyped value 8. Only if the JSON input has a feedback field return 9. ' +
        'Output exactly one digit and nothing else.');
    const blue = await add('Bravo', 1, ['blue score'], 'Return just the digit 6.');
    const total = await add('Charlie', 0, ['sum scores'], 'Add the two actual dependency reports as supplied. ' +
        'Do not replace any value with a target value. Return only the decimal digits of this sum.');
    const idle = await add('Delta', 1, ['spelling correction'], 'Check spelling only.');
    const agentId = await add('Supervisor', 2, ['coordination'], 'Use the verified total report. ' +
        'Place only its decimal digits in the JSON evidence string.', { subteam: [red, blue, total, idle], autonomous: true });
    const { chatId: conversationId } = await api('chat.create', { agentId });
    const { projectId, groupId } = await api('project.create', { name: 'Score review', assistant: { name: 'Coordinator' } });
    const { memberId } = await api('project.add', { projectId, groupId, agentId });
    const text = 'Supervisor must have the red score specialist plus the blue score specialist work independently in parallel. ' +
        'The sum specialist must receive both reports to add their actual numbers. Red must equal 9. Blue must equal 6. ' +
        'Return any incorrect score to its producer before accepting the total. Deliver only the final sum in digits.';
    const planned = await api('project.auto', { requestId: crypto.randomUUID(), projectId, groupId, conversationId, text });
    const plan = planned.projects[0].tasks[0];
    assert.equal(plan.stage, 'pending');
    assert.deepEqual(plan.steps.map(s => s.memberId), [memberId]);
    assert.ok(plan.steps[0].delegation.autonomous);
    assert.ok((await api('index')).capabilities.autonomous);
    const task = { projectId, taskId: plan.id, conversationId };
    console.log('Approved one supervisor with four eligible members.');
    await api('project.approve', { ...task, revision: plan.revision, confirm: true, confirmDelegation: true,
        confirmAutonomous: true });
    const report = await waitFor(async () => {
        const current = (await api('project.list')).projects[0].tasks[0];
        return current.stage !== 'running' && current;
    }, 630000);
    assert.equal(report.stage, 'review', report.error);
    const delivery = report.steps[0];
    assert.equal(delivery.status, 'succeeded');
    const [{ owner, jobs }] = delivery.coordination.decisions;
    assert.equal(owner, '');
    assert.deepEqual(delivery.delegated, [red, blue, total]);
    assert.equal(jobs.length, 3);
    const job = id => jobs.find(entry => entry.agentId === id);
    assert.equal(job(idle), undefined);
    assert.deepEqual(job(red).after, []);
    assert.deepEqual(job(blue).after, []);
    assert.deepEqual(new Set(job(total).after), new Set([red, blue]));
    assert.ok(job(red).feedback?.trim(), 'First red score was not returned for correction');
    assert.deepEqual([red, blue, total].map(id => job(id).attempts), [2, 1, 2]);
    assert.ok(delivery.result.trim() === '15', 'Wrong final sum');
    if ((await api('index')).capabilities.progress) {
        const events = delivery.progress;
        const started = id => events.filter(e => e.kind === 'started' && e.agentId === id);
        assert.deepEqual([red, blue, total, idle].map(id => started(id).length), [2, 1, 2, 0]);
        assert.equal(events.find(e => e.kind === 'returned')?.agentId, red);
        assert.equal(events.find(e => e.kind === 'accepted')?.attempt, 2);
        assert.equal(events.at(-1).kind, 'synthesizing');
        console.log('Verified', events.length, 'subtask events including correction and re-review.');
    }
    const accepted = await api('project.review', { ...task, decision: 'accept', feedback: 'Red corrected and sum verified.' });
    assert.equal(accepted.projects[0].tasks[0].stage, 'done');
    console.log('Verified two parallel producers, dependent sum, one unused member, targeted revision, acceptance: 15.');
}

async function team() {
    const external = mode === 'plan';
    const assistant = { name: 'Coordinator', engine: external ? engines[0] : 'offline',
        instructions: 'Only plan the listed arithmetic orders in sequence. No additional work. Do not compute the answers.' };
    const { projectId, groupId } = await api('project.create', { name: 'Arithmetic relay', assistant });
    const names = ['Alpha', 'Bravo', 'Charlie'];
    const ids = [];
    const goals = [];
    const expected = [];
    let number = 2;
    let conversationId;
    for (const [i, engine] of engines.entries()) {
        const config = { name: names[i], engine, instructions, skills: ['arithmetic'] };
        const agentId = native ? (await api('agent.create', { ...config, nativeTeam: true })).agentId : undefined;
        const { memberId } = await api('project.add', { projectId, groupId, ...(agentId ? { agentId } : config) });
        if (agentId && !conversationId) conversationId = (await api('chat.create', { agentId })).chatId;
        await bind(agentId ?? 'member/' + projectId + '/' + memberId, i);
        ids.push(memberId);
        goals.push(names[i] + (i ? ' applies arithmetic to the immediately preceding evidence' : ' applies arithmetic to 2'));
        number = (number + i + 3) * (i + 2);
        expected.push(String(number));
    }
    const [group] = (await api('project.list')).projects.find(p => p.id === projectId).groups;
    const proposed = await api('project.auto', { projectId, groupId, conversationId, text: goals.join(' then '),
        requestId: crypto.randomUUID(), plannerId: group.leadId, plannerRevision: group.plannerRevision, confirmPlanner: external });
    const plan = external ? await waitFor(async () => {
        const current = (await api('project.list')).projects[0].tasks[0];
        return current.stage !== 'planning' && current;
    }, 150000) : proposed.projects[0].tasks[0];
    assert.equal(plan.stage, 'pending');
    assert.deepEqual(plan.steps.map(s => s.memberId), ids);
    assert.deepEqual(plan.steps.map(s => s.after), ids.map((_, i) => i ? ['D' + i] : []));
    console.log('Plan verified:', assistant.engine, 'planner,', ids.length, 'sequential orders.');
    if (native) assert.ok(plan.steps.every(s => s.nativeTeam === true));
    const task = { projectId, taskId: plan.id, conversationId };
    await api('project.approve', { ...task, revision: plan.revision, confirm: true, confirmNativeTeam: native,
        includeContext: true, contextRevision: (await api('index')).contextRevision });
    let count = 0;
    const report = await waitFor(async () => {
        const current = (await api('project.list')).projects[0].tasks[0];
        while (count < ids.length && !['running', 'pending'].includes(current.steps[count].status)) {
            const row = current.steps[count];
            console.log(row.id, engines[count], row.status, row.result.trim() === expected[count] ? 'verified ' + expected[count] : 'unverified');
            if (native) console.log('children', row.children ?? [], row.error ?? '');
            count++;
        }
        return current.stage !== 'running' && current;
    }, 150000 * ids.length);
    assert.equal(report.stage, 'review', report.error);
    if (native) {
        assert.equal(report.conversationId, conversationId);
        assert.equal(new Set(report.steps.flatMap(s => s.children ?? [])).size, 2 * ids.length);
        if ((await api('index')).capabilities.nativeProgress) report.steps.forEach(verifyNativeProgress);
    }
    assert.ok(report.steps.every((s, i) => s.status === 'succeeded' && s.result.trim() === expected[i]), 'Incorrect handoff');
    const result = await api('project.review', { ...task, decision: 'accept', feedback: 'All relay outputs verified.' });
    assert.equal(result.projects[0].tasks[0].stage, 'done');
    console.log('Approval, handoff and acceptance verified');
}

try {
    hub = await startHub({ port: 0, home, dataDir: path.join(home, 'hub') });
    token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1];
    assert.ok((await api('index')).capabilities.acp, 'ACP is not enabled');
    if (mode === 'autonomous') await autonomousTeam();
    else if (hierarchy) await subteam();
    else if (!personal) await team();
    else {
        const results = await Promise.allSettled(engines.map(chat));
        for (const r of results) if (r.status === 'rejected') {
            console.error(r.reason.message);
            process.exitCode = 1;
        }
    }
} finally {
    await hub?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
