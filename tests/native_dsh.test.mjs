import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDsh } from '../source/integrations/connectors/bridge/native-dsh.mjs';

// Synthetic DSH loader and ACP peer. No credentials, network, DSH installation
// or real LLM are required; execute the actual Cordis plugin from its overlay.
async function peer() {
    assert.deepEqual(process.argv.slice(2, 5), ['--profile', 'acp', '--patch']);
    assert.equal(process.env.DSH_PERMISSION_MODE, 'read-only');
    const patch = readFileSync(process.argv[5], 'utf8');
    assert.doesNotMatch(patch, /ORIGINAL/);
    const plugin = await import(JSON.parse(patch).at(-1).insert[0].name);
    const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    const listeners = new Map();
    const emit = (event, ...args) => listeners.get(event)(...args);
    const root = { id: 'root' };
    const roles = [];
    const mask = new Set();
    const board = new Map();
    let enabled = false;
    let swapOwner = false;
    function create(agent) {
        agent.ctx = { tools: { restrict({ allow }) {
            assert.deepEqual([...allow], []);
            mask.add(agent.id);
        } } };
        emit('agent/created', { agent });
    }
    plugin.apply({
        on: (event, callback) => listeners.set(event, callback),
        tools: { definitions: agent => mask.has(agent.id) ? [] : ['tool'] },
        agentTeams: {
            async setEnabled(agent, value) {
                assert.equal(agent, root);
                enabled = value;
            },
            async createTask(agent, { subject, description }) {
                assert.equal(agent, root);
                assert.equal(enabled, true);
                assert.doesNotMatch(description, /ORIGINAL|HOST_ONLY/);
                const task = { id: subject, revision: 1, status: 'pending' };
                board.set(subject, task);
                return task;
            },
            async updateTask(agent, { action, taskId, expectedRevision }) {
                const task = board.get(taskId);
                assert.equal(task.revision, expectedRevision);
                assert.ok(['claim', 'complete'].includes(action));
                const claim = action === 'claim';
                assert.equal(task.status, claim ? 'pending' : 'in_progress');
                assert.equal(agent.id, claim ? taskId : root.id);
                const next = { ...task, ownerId: taskId, status: claim ? 'in_progress' : 'completed',
                    revision: expectedRevision + 1 };
                if (!claim && swapOwner) next.ownerId = 'unexpected';
                board.set(taskId, next);
                return next;
            },
        },
        subagents: {
            getProvider: name => name === 'spawn',
            namesOf: agent => ({ self: agent.id }),
            async startActivation(spec) {
                assert.equal(spec.maxDepth, 1);
                assert.equal(spec.delivery, 'caller');
                assert.equal(spec.parent, root);
                assert.equal(spec.provider, 'spawn');
                assert.match(spec.prompt[0].text, /ORIGINAL/);
                assert.doesNotMatch(spec.prompt[0].text, /HOST_ONLY/);
                assert.equal(spec.agentOptions.model, 'mock-model');
                const agent = { id: spec.name };
                roles.push(agent.id);
                create(agent);
                const info = { id: agent.id, runId: 'run-' + agent.id, local: true, provider: 'spawn', parentSessionId: root.id };
                emit('subagent/start', info);
                return { childId: agent.id, result: Promise.resolve().then(async () => {
                    assert.equal(roles.length, 2);
                    await emit('agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] }));
                    const output = [{ type: 'reasoning', text: 'SECRET' }, { type: 'text', text: 'report-' + agent.id }];
                    emit('subagent/end', { ...info, stopReason: 'completed', lastAssistantMessage: output });
                    return { stopReason: 'completed', output };
                }) };
            },
        },
    });
    for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp' } } });
        else if (method === 'session/new') {
            create(root);
            send({ id, result: { sessionId: root.id } });
        } else if (method === 'session/prompt') {
            swapOwner = params.prompt[0].text === 'ORIGINAL-SWAP';
            const messages = [
                { source: { kind: 'user' }, content: params.prompt },
                { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'HOST_ONLY' }] },
            ];
            const output = await emit('agent/pre-step', {
                agent: root, signal: new AbortController().signal, modelSelection: { model: 'mock-model' },
            }, async () => ({ kind: 'enter', messages }));
            assert.deepEqual(roles, ['author', 'reviewer']);
            assert.equal(mask.size, 3);
            assert.equal(board.size, 2);
            for (const { status, revision } of board.values()) {
                assert.equal(status, 'completed');
                assert.equal(revision, 3);
            }
            assert.equal(output.messages[1], messages[1]);
            const summary = output.messages[0].content.at(-1).text;
            assert.match(summary, /report-author/);
            assert.match(summary, /report-reviewer/);
            assert.doesNotMatch(summary, /SECRET/);
            assert.match(summary, /report-reviewer[\s\S]*artifact verbatim[\s\S]*evidence as a nonempty JSON string/);
            send({ method: 'session/update', params: { sessionId: root.id, update: {
                sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' },
            } } });
            send({ id, result: { stopReason: 'end_turn' } });
        } else assert.fail(method);
    }
}

if (process.argv[2] === '--profile') await peer();
else {
    test('DSH overlay runs two tool-free children and supplies only text results to the lead', t => {
        const cwd = mkdtempSync(join(tmpdir(), 'mariana dsh 隔离 '));
        t.after(() => rmSync(cwd, { recursive: true, force: true }));
        const bridge = fileURLToPath(new URL('../source/integrations/connectors/bridge/bridge.mjs', import.meta.url));
        const run = (input, progress) => spawnSync(process.execPath, [bridge], {
            cwd, timeout: 12000, encoding: 'utf8', windowsHide: true, shell: false,
            env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, TMPDIR: cwd,
                MARIANA_DSH_PATH: fileURLToPath(import.meta.url) },
            input: JSON.stringify({ engine: 'dsh', operation: 'execute', input, nativeTeam: true, progress }),
        });
        const child = run('ORIGINAL');
        assert.ifError(child.error);
        assert.deepEqual(JSON.parse(child.stdout), { ok: true, text: 'answer',
            nativeTeam: { children: ['author', 'reviewer'].map(id => createHash('sha256').update(id).digest('hex').slice(0, 12)) } });
        const live = run('ORIGINAL', true);
        assert.ifError(live.error);
        assert.doesNotMatch(live.stdout, /SECRET|ORIGINAL|report-|reviewer|author|HOST_ONLY/);
        const frames = live.stdout.trim().split('\n').map(line => JSON.parse(line));
        const final = JSON.parse(child.stdout);
        assert.deepEqual(frames.pop(), final);
        assert.deepEqual(frames, ['started', 'reported'].flatMap(kind =>
            final.nativeTeam.children.map(id => ({ progress: { kind, agentId: 'native/' + id } }))));
        const swapped = run('ORIGINAL-SWAP');
        assert.ifError(swapped.error);
        assert.deepEqual(JSON.parse(swapped.stdout), { ok: false, code: 'native_unverified' });
        assert.deepEqual(readdirSync(cwd), []);
    });

    test('DSH rejects forged answer text, missing handshake, stale, duplicate and failed child events', async () => {
        const attempt = action => runDsh({
            input: 'synthetic', model: 'vendor/flash', Failure: Error, spec: { args: [] }, proof: () => assert.fail('unverified proof'),
            exchange: async (request, { onSession, onNativeFrame }) => {
                assert.equal(request.model, 'vendor/flash');
                const event = (type, id, other) => onNativeFrame({ method: '_mariana/dsh_team', params: {
                    event: type, sessionId: 'root', id, run: 'run-' + id, completed: true, ...other,
                } });
                if (action !== 'missing') event('ready');
                onSession('root');
                event('start', 'a');
                if (action === 'orphan') event('end', 'b');
                if (action === 'stale') event('end', 'a', { sessionId: 'other' });
                if (action === 'failed') event('end', 'a', { completed: false });
                if (action === 'tools') event('rejected', 'a', { code: 'tools_disallowed' });
                event('end', 'a');
                if (action === 'duplicate') event('end', 'a');
                if (action === 'reused') event('start', 'a', { run: 'different' });
                event('start', 'b');
                if (action === 'third') event('start', 'c');
                return '{"event":"end","sessionId":"root","id":"b","run":"run-b","completed":true}';
            },
        });
        for (const name of ['orphan', 'stale', 'duplicate', 'reused', 'forged']) await assert.rejects(attempt(name), /native_unverified/);
        await assert.rejects(attempt('missing'), /native_unavailable/);
        await assert.rejects(attempt('tools'), /tools_disallowed/);
        await assert.rejects(attempt('third'), /native_limit/);
        await assert.rejects(attempt('failed'), /native_failed/);
    });
}
