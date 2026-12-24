// Synthetic ACP peer. It never imports or launches an actual engine.
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const { name, badEvidence, track, teamTask } = JSON.parse(readFileSync(new URL('package.json', import.meta.url)));
const activity = new URL('activity', import.meta.url);
if (teamTask) appendFileSync(activity, 'started\n');
const dsh = name === '@deepseek-ai/dsh';
if (dsh) assert.deepEqual(process.argv.slice(2), ['--profile', 'acp']);
const sessionId = 'test';
function send(frame) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
}
function update(text, id = 'final', kind = 'agent_message_chunk', session = sessionId) {
    send({ method: 'session/update', params: { sessionId: session,
        update: { sessionUpdate: kind, messageId: id, content: { type: 'text', text } } } });
}
let pending;
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === 'initialize') {
        assert.equal(params.protocolVersion, 1);
        send({ id, result: { protocolVersion: 1, agentInfo: { name: dsh ? 'deepseek-harness-acp' : name } } });
    } else if (method === 'session/new') {
        assert.equal(params.cwd, process.cwd());
        assert.deepEqual(params.mcpServers, []);
        send({ id, result: { sessionId, models: { availableModels: [{ modelId: 'test-model' }] } } });
    } else if (method === 'session/set_model') {
        assert.equal(params.modelId, 'test-model');
        send({ id, result: {} });
    } else if (method === 'session/prompt') {
        if (track) writeFileSync(new URL('called', import.meta.url), '');
        assert.equal(params.sessionId, sessionId);
        const text = params.prompt[0].text;
        let reply = text;
        if (teamTask) {
            const request = JSON.parse(text.slice(text.indexOf('\n\n')));
            const [engine, before, decision, evidence] = {
                verify: ['@agentclientprotocol/codex-acp', '', 'pass', 'review-draft'],
                review: ['@agentclientprotocol/claude-agent-acp', 'review-draft', 'approve', 'reviewed'],
                build: ['@deepseek-ai/dsh', 'reviewed', 'done', 'delivered'],
            }[request.action];
            assert.equal(name, engine);
            assert.equal(request.order, 'order-1');
            assert.equal(request.method, 'verify');
            assert.equal(request.artifact, teamTask);
            assert.equal(request.evidence, before);
            appendFileSync(activity, request.action + '\n');
            reply = JSON.stringify({ ...request, decision, evidence });
        } else if (text.startsWith('Synthetic handoff')) {
            const request = JSON.parse(text.slice(text.indexOf('\n\n')));
            const [expectedEngine, before, decision, evidence] = {
                verify: ['@agentclientprotocol/codex-acp', '', 'pass', 'abc'],
                review: ['@agentclientprotocol/claude-agent-acp', 'abc', 'approve', 'ABC'],
                build: ['@deepseek-ai/dsh', 'ABC', 'done', 'CBA'],
            }[request.action];
            assert.equal(name, expectedEngine);
            assert.equal(request.evidence, before);
            reply = JSON.stringify({ ...request, decision, evidence: badEvidence ? 'wrong' : evidence });
        }
        if (text === 'permission') {
            pending = id;
            send({ id: 81, method: 'session/request_permission', params: { sessionId } });
            continue;
        }
        if (text === 'credential') {
            send({ id, error: { code: -32000, message: 'NEVER_FORWARD_CREDENTIAL' } });
            continue;
        }
        if (text === 'disconnect') process.exit(1);
        if (text === 'invalid') {
            process.stdout.write('broken frame\n');
            continue;
        }
        if (text === 'unmarked') update('NEVER_FORWARD_ENGINE_ERROR', null);
        if (text === 'tool') update('tool', 'tool', 'tool_call');
        update('private', 'reasoning', 'agent_thought_chunk');
        update('other', 'wrong', 'agent_message_chunk', 'another-session');
        update('intermediate', 'draft');
        update(reply.slice(0, 1));
        update(reply.slice(1));
        send({ id, result: { stopReason: ['cancelled', 'max_tokens'].includes(text) ? text : 'end_turn' } });
    } else if (id === 81) {
        assert.equal(result.outcome.outcome, 'cancelled');
        update('NEVER_FORWARD_PERMISSION');
        send({ id: pending, result: { stopReason: 'end_turn' } });
    } else {
        throw new Error('unknown method');
    }
}
