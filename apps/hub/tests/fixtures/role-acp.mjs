// Synthetic ACP process. Test only; it must never see the real user's credentials.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const { name } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
const writer = name === '@agentclientprotocol/codex-acp';
const role = writer ? 'writer' : 'editor';
const sessionId = 'fake-' + role;
assert.doesNotMatch(process.argv.join(' '), /PRIVATE_|TASK_BODY/);
assert.ok(!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY);
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));

for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentInfo: { name } } });
    } else if (method === 'session/new') {
        send({ id, result: { sessionId } });
    } else {
        assert.equal(method, 'session/prompt');
        assert.equal(params.sessionId, sessionId);
        const prompt = params.prompt[0].text;
        const request = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n')));
        if (request.action === 'plan' || !request.action) {
            let answer;
            if (request.action === 'plan') {
                assert.ok(writer);
                assert.ok(!prompt.includes('WORKER_ONLY'));
                const { positions, previous, feedback } = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"planner"')));
                if (feedback) {
                    assert.deepEqual(previous.map(s => s.id), ['D1', 'D2']);
                    assert.ok(previous.every(s => !('result' in s) && !('status' in s)));
                } else assert.deepEqual(previous, []);
                const seat = positions.find(pos => pos.name === 'editor');
                assert.deepEqual(seat.skills, ['校对']);
                const step = (id, after) => ({
                    id, groupId: seat.groupId, memberId: seat.memberId, after, reason: '擅长校对',
                    goal: '核对段落' + id, acceptance: '报告错别字和位置',
                });
                const steps = [step('D1', []), step('D2', ['D1'])];
                if (request.artifact === 'BAD_PLAN') steps[0].groupId = 'outside';
                const adapted = prompt.includes('Do NOT include order, revision, artifact');
                if (request.artifact === 'REJECT_PLAN') {
                    answer = adapted
                        ? { decision: 'reject', reason: '无法为该任务拟定方案' }
                        : { ...request, decision: 'reject', evidence: '无法为该任务拟定方案' };
                } else {
                    answer = adapted ? { steps } : { ...request, decision: 'proposed', evidence: JSON.stringify({ steps }) };
                }
            } else {
                assert.ok(!writer);
                assert.ok(prompt.includes('WORKER_ONLY'));
                assert.equal(request.goal, '核对段落' + request.order);
                assert.deepEqual(request.evidence, request.order === 'D1' ? {} : { D1: 'checked D1' });
                if (request.artifact === 'HOLD') continue;
                answer = { order: request.order, decision: request.artifact === 'REFUSE' ? 'reject' : 'approved',
                    evidence: 'checked ' + request.order };
            }
            send({ method: 'session/update', params: { sessionId, update: {
                sessionUpdate: 'agent_message_chunk', messageId: 'response', content: { type: 'text', text: JSON.stringify(answer) },
            } } });
            send({ id, result: { stopReason: 'end_turn' } });
            continue;
        }
        const project = request.action.startsWith('step-');
        if (project) {
            assert.equal(request.action, writer ? 'step-1' : 'step-3');
            assert.ok(prompt.includes('GOAL_' + role));
            assert.ok(!prompt.includes('GOAL_' + (writer ? 'editor' : 'writer')));
            assert.ok(prompt.includes('INSTRUCTIONS_' + role));
        } else {
            assert.ok(prompt.includes('label-' + role) && prompt.includes('role ' + role));
            assert.equal(request.action, writer ? 'draft' : 'review');
        }
        assert.equal(request.artifact, 'TASK_BODY');
        assert.equal(request.evidence, writer ? '' : 'simulated:draft');
        const expected = project || request.order === 'default' ? [] : ['PRIVATE_SKILL_' + role, 'PRIVATE_MEMORY_' + role];
        assert.deepEqual(prompt.match(/PRIVATE_\w+/g) ?? [], expected);
        if (request.order === 'failure') {
            send({ id, error: { code: -32603, message: 'PRIVATE_ERROR_' + role } });
            continue;
        }
        const answer = { ...request, decision: !project && writer ? 'ready' : 'approved', evidence: writer ? 'draft' : 'reviewed' };
        const update = { sessionUpdate: 'agent_message_chunk', messageId: 'answer',
            content: { type: 'text', text: JSON.stringify(answer) } };
        send({ method: 'session/update', params: { sessionId, update } });
        send({ id, result: { stopReason: 'end_turn' } });
    }
}
