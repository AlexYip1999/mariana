// Each model call starts in its own process inside the isolated ACP directory.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const name = '@agentclientprotocol/codex-acp';
const sessionId = 'dispatch-fixture';
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const members = ['Writer', 'Artist', 'Editor', 'Auditor'];
const skills = ['copy', 'art', 'synthesis', 'audit'];
const models = ['Alpha', 'Bravo', ...members].map(id => 'model_' + id);
const jobs = [
    { member: 1, goal: 'write copy', after: [] },
    { member: 2, goal: 'make art', after: [] },
    { member: 3, goal: 'combine both', after: [1, 2] },
];
const correction = { member: 1, feedback: 'correct the title' };
const reports = revised => [revised ? 'REPORT_fixed' : 'REPORT_draft', 'REPORT_art',
    revised ? 'REPORT_final' : 'REPORT_rough'];
const direct = revised => reports(revised).map((report, i) => ({ name: members[i], report }));

// Neither independent worker can finish before both have started. Exclusive
// markers also reject a second call to the unaffected artist during revision.
async function rendezvous(worker) {
    const marker = id => path.join(import.meta.dirname, id + '.ready');
    await writeFile(marker(worker), '', { flag: 'wx' });
    const other = marker(worker === 'Writer' ? 'Artist' : 'Writer');
    for (let i = 0; i < 250 && !existsSync(other); i++) await delay(20);
    assert.ok(existsSync(other), 'independent calls did not overlap');
    // The test releases both producers only after observing their live starts.
    const gate = path.join(import.meta.dirname, 'await-progress');
    for (let i = 0; i < 250 && existsSync(gate); i++) await delay(20);
    assert.ok(!existsSync(gate), 'waiting for a model response would deadlock progress');
}

async function answer(worker, prompt) {
    const input = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n')));
    if (input.operation === 'plan' || input.operation === 'review') {
        assert.equal(worker, 'Alpha');
        assert.doesNotMatch(prompt, /PRIVATE_|ROLE_|model_/);
        if (input.operation === 'plan') {
            assert.deepEqual(input.members, members.map((name, i) => ({ member: i + 1, name, skills: [skills[i]] })));
            assert.doesNotMatch(prompt, /REPORT_/);
            if (input.task.artifact === 'outside roster') return { jobs: [{ ...jobs[0], member: 5 }] };
            assert.match(input.task.goal, /prepare/);
            return { jobs };
        }
        const revised = !!input.previous;
        assert.deepEqual(input.jobs, jobs.map((job, i) => ({ ...job, report: reports(revised)[i] })));
        if (!revised) return { decision: 'revise', ...correction };
        assert.deepEqual(input.previous, correction);
        assert.doesNotMatch(prompt, /REPORT_draft|REPORT_rough/);
        return { decision: 'accept' };
    }
    assert.deepEqual(prompt.match(/PRIVATE_\w+/g), ['PRIVATE_' + worker]);
    assert.deepEqual(prompt.match(/ROLE_\w+/g), ['ROLE_' + worker]);
    if (worker === 'Writer' || worker === 'Artist') {
        const index = members.indexOf(worker);
        assert.equal(input.goal, jobs[index].goal);
        if (input.feedback) {
            assert.equal(worker, 'Writer');
            assert.equal(input.feedback, correction.feedback);
            assert.equal(input.previousReport, 'REPORT_draft');
            assert.deepEqual(prompt.match(/REPORT_\w+/g), ['REPORT_draft']);
            return 'REPORT_fixed';
        }
        assert.doesNotMatch(prompt, /REPORT_/);
        await rendezvous(worker);
        return reports(false)[index];
    }
    assert.doesNotMatch(prompt, /correct the title/);
    if (worker === 'Editor') {
        assert.equal(input.goal, jobs[2].goal);
        const revised = input.dependencies[0].report === 'REPORT_fixed';
        assert.deepEqual(input.dependencies, direct(revised).slice(0, 2));
        assert.deepEqual(prompt.match(/REPORT_\w+/g), reports(revised).slice(0, 2));
        return reports(revised)[2];
    }
    if (worker === 'Alpha') {
        assert.deepEqual(input.reports, direct(true).map((item, i) => ({
            ...item, reviewed: true, goal: jobs[i].goal, attempts: i === 1 ? 1 : 2,
            after: jobs[i].after.map(member => members[member - 1]),
        })));
        assert.deepEqual(prompt.match(/REPORT_\w+/g), reports(true));
        return { order: input.order, decision: 'approved', evidence: 'final delivery' };
    }
    assert.equal(worker, 'Bravo');
    assert.doesNotMatch(prompt, /REPORT_/);
    assert.deepEqual(input.evidence, { D1: 'final delivery' });
    return { order: input.order, decision: 'approved', evidence: 'accepted' };
}

let worker;
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentInfo: { name } } });
    else if (method === 'session/new') send({ id, result: {
        sessionId, models: { availableModels: models.map(modelId => ({ modelId })) },
    } });
    else if (method === 'session/set_model') {
        assert.ok(models.includes(params.modelId));
        worker = params.modelId.slice('model_'.length);
        send({ id, result: { currentModelId: params.modelId } });
    } else {
        assert.equal(method, 'session/prompt');
        const result = await answer(worker, params.prompt[0].text);
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        send({ method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text },
        } } });
        send({ id, result: { stopReason: 'end_turn' } });
    }
}
