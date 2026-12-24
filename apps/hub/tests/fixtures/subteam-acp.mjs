// A different ACP process receives each node. Check isolation at the actual
// wire boundary, including the next top-level order in the same project.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const name = '@agentclientprotocol/codex-acp';
const sessionId = 'subteam-fixture';
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const models = ['Alpha', 'Bravo', 'branch', 'leaf', 'peer'];
let model;
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentInfo: { name } } });
    else if (method === 'session/new') send({ id, result: {
        sessionId, models: { availableModels: models.map(modelId => ({ modelId })) },
    } });
    else if (method === 'session/set_model') {
        model = params.modelId;
        assert.ok(models.includes(model));
        send({ id, result: { currentModelId: model } });
    } else {
        assert.equal(method, 'session/prompt');
        const prompt = params.prompt[0].text;
        assert.deepEqual(prompt.match(/PRIVATE_\w+/g), ['PRIVATE_' + model]);
        assert.deepEqual(prompt.match(/ROLE_\w+/g), ['ROLE_' + model]);
        const direct = { Alpha: ['branch', 'peer'], branch: ['leaf'] }[model] ?? [];
        assert.deepEqual(prompt.match(/REPORT_\w+/g) ?? [], direct.map(child => 'REPORT_' + child));
        const request = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n')));
        assert.deepEqual(request.reports ?? [], direct.map(child => ({ name: child, report: 'REPORT_' + child })));
        let text = 'REPORT_' + model;
        if (model === 'Alpha' || model === 'Bravo') {
            if (model === 'Bravo') {
                assert.deepEqual(request.evidence, request.action ? 'ready' : { D1: 'ready' });
            }
            delete request.reports;
            const evidence = model === 'Alpha' ? 'ready' : 'accepted';
            const header = request.action ? request : { order: request.order };
            text = JSON.stringify({ ...header, decision: 'approved', evidence });
        } else assert.match(request.goal, /prepare/);
        send({ method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text },
        } } });
        send({ id, result: { stopReason: 'end_turn' } });
    }
}
