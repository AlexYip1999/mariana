// Test-only Codex adapter. Inspect exactly what the native bridge sent.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

assert.ok(!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY);
const name = '@agentclientprotocol/codex-acp';
const sessionId = 'chat-fixture';
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentInfo: { name } } });
    else if (method === 'session/new') send({ id, result: { sessionId } });
    else {
        assert.equal(method, 'session/prompt');
        const prompt = params.prompt[0].text;
        assert.doesNotMatch(prompt, /PRIVATE|DO_NOT_SHARE/);
        assert.match(prompt, /自定义职责/);
        const request = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n')));
        const history = JSON.parse(prompt.split('\nContext:\n')[1].split('\n\n')[0]);
        assert.equal(request.action, 'answer');
        if (request.artifact === '等待取消') continue;
        if (request.artifact === '协议') {
            send({ id, error: { code: -32603, message: 'Internal error',
                data: { details: 'API error: 403 当前账号尚未确认使用协议。请在 CodeMaker Hub 的通知中心查看。PRIVATE_DETAIL' } } });
            continue;
        }
        if (request.artifact === '失败') {
            send({ id, error: { code: -32603, message: 'PRIVATE_ERROR' } });
            continue;
        }
        const evidence = JSON.stringify({ history, echo: request.artifact });
        const text = JSON.stringify({ ...request, decision: 'answered', evidence });
        const update = { sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text } };
        send({ method: 'session/update', params: { sessionId, update } });
        send({ id, result: { stopReason: 'end_turn' } });
    }
}
