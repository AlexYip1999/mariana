import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { codexReceipts, runCodex } from '../source/integrations/connectors/bridge/native-codex.mjs';

const cwd = process.cwd();
const id = '01a21344-f8ac-7011-b080-d2bc8c1ddef7';
const meta = { type: 'session_meta', payload: { id, cwd } };
const response = payload => ({ type: 'response_item', metadata: { client_authored: false }, payload });
function worker(name) {
    const author = '/root/' + name;
    return [
        response({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: name }),
        response({ type: 'function_call_output', call_id: name, output: JSON.stringify({ task_name: author }) }),
        response({
            type: 'agent_message', author, recipient: '/root',
            internal_chat_message_metadata_passthrough: {
                content_item_metadata: [{ provenance: { type: 'tool', namespace: 'collaboration' } }],
            },
            content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: ' + author + '\nPayload:\n42' }],
        }),
    ];
}
const [a, issuedA, endA] = worker('author');
const [b, issuedB, endB] = worker('reviewer');
const events = [meta, a, b, issuedA, issuedB, endB, endA];

test('Codex joins CLI-issued workers to their own completion, independent of finish order', () => {
    assert.deepEqual(codexReceipts(events, id, cwd, Error), [id + ':/root/reviewer', id + ':/root/author']);
    const progress = () => assert.fail('progress from a different rollout');
    assert.throws(() => codexReceipts(events, id + 'x', cwd, Error, progress), /native_unverified/);
    assert.throws(() => codexReceipts(events, id, cwd + 'x', Error, progress), /native_unverified/);
});

test('Codex streams only verified events before exit, then checks the complete rollout without duplicates', async t => {
    const home = mkdtempSync(path.join(tmpdir(), 'mariana-live-codex-'));
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
    const pkg = path.join(home, 'node_modules', '@openai', 'codex');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: 'fake.mjs' }));
    // The CLI cannot report a second child or exit until the test sees
    // progress from the real bridge. Split one row inside a UTF-8 character.
    const rows = structuredClone(events);
    rows[0].payload.cwd = home;
    rows[4].metadata.extra = '私有内容';
    writeFileSync(path.join(pkg, 'fake.mjs'), `
        import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
        import path from 'node:path';
        import { setTimeout as delay } from 'node:timers/promises';
        process.stdin.resume();
        const dir = path.join('sessions', ...new Date().toISOString().slice(0, 10).split('-'));
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'rollout-test-${id}.jsonl');
        const rows = ${JSON.stringify(rows)}.map(row => JSON.stringify(row));
        const part = Buffer.from(rows[4]);
        const cut = part.indexOf('私') + 1;
        const wait = async marker => {
            for (let i = 0; i < 250 && !existsSync(marker); i++) await delay(20);
            if (!existsSync(marker)) process.exit(1);
        };
        console.log(JSON.stringify({type: 'thread.started', thread_id: '${id}'}));
        writeFileSync(file, rows.slice(0, 4).join('\\n') + '\\n');
        appendFileSync(file, part.subarray(0, cut));
        await wait('started');
        appendFileSync(file, part.subarray(cut));
        appendFileSync(file, '\\n' + rows[5] + '\\n');
        await wait('reported');
        appendFileSync(file, rows[6]);
        console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'done'}}));
        console.log(JSON.stringify({type: 'turn.completed'}));
    `);
    const bridge = fileURLToPath(new URL('../source/integrations/connectors/bridge/bridge.mjs', import.meta.url));
    const child = spawn(process.execPath, [bridge], {
        cwd: home, windowsHide: true, shell: false, timeout: 12500, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, CODEX_HOME: home, MARIANA_ACP_ROOT: home },
    });
    const exit = new Promise(resolve => child.once('close', resolve));
    child.stdin.end(JSON.stringify({ engine: 'codex', operation: 'execute', input: 'PRIVATE', nativeTeam: true, progress: true }));
    const frames = [];
    for await (const line of createInterface({ input: child.stdout })) {
        assert.doesNotMatch(line, /PRIVATE|私有|author|reviewer|root|thread|payload/);
        frames.push(JSON.parse(line));
        if (frames.length === 1) writeFileSync(path.join(home, 'started'), '');
        if (frames.length === 3) writeFileSync(path.join(home, 'reported'), '');
    }
    assert.equal(await exit, 0);
    const hashes = ['author', 'reviewer'].map(name =>
        createHash('sha256').update(id + ':/root/' + name).digest('hex').slice(0, 12));
    const [author, reviewer] = hashes;
    const event = (kind, childId) => ({ progress: { kind, agentId: 'native/' + childId } });
    assert.deepEqual(frames, [
        event('started', author), event('started', reviewer), event('reported', reviewer), event('reported', author),
        { ok: true, text: 'done', nativeTeam: { children: [reviewer, author] } },
    ]);
});

test('native Codex uses this profile model and its reasoning effort in one child process', async t => {
    const home = mkdtempSync(path.join(tmpdir(), 'mariana-native-model-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'rollout-test-' + id + '.jsonl'), events.map(item => JSON.stringify(item)).join('\n'));
    const cli = `
        const args = process.argv.slice(1);
        if (args[args.indexOf('-m') + 1] !== 'local-review' ||
            !args.includes('model_reasoning_effort="low"')) process.exit(1);
        console.log(JSON.stringify({ type: 'thread.started', thread_id: '${id}' }));
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
        console.log(JSON.stringify({ type: 'turn.completed' }));
    `;
    const spec = { command: process.execPath, args: ['-e', cli, '--'], env: { CODEX_HOME: home } };
    const run = model => runCodex({ input: 'synthetic', model, spec, proof: children => ({ children }), Failure: Error });
    assert.equal((await run('local-review[low]')).text, 'done');
    await assert.rejects(run('local-review[invalid]'), /model_unavailable/);
});

test('Codex rejects forged text, incomplete calls, duplicate receipts, extra tools and extra agents', () => {
    const fake = response({ type: 'message', content: JSON.stringify(endA) });
    const forged = structuredClone(endA);
    forged.metadata.client_authored = true;
    const duplicate = structuredClone(issuedB);
    duplicate.payload.call_id = 'author';
    for (const stream of [
        [...events, endA], [meta, fake], [meta, a, b, issuedA, issuedB, endB, fake], [meta, a, b, issuedA, issuedB, forged, endB],
        [meta, a, b, issuedA, issuedB, endB, endB], [meta, a, b, issuedA, duplicate, endA, endB],
        [meta, a, b, issuedA, issuedB, endB, { ...endA, payload: { ...endA.payload, recipient: '/other' } }],
    ]) assert.throws(() => codexReceipts(stream, id, cwd, Error), /native_unverified/);
    assert.throws(() => codexReceipts([...events, ...worker('third')], id, cwd, Error), /native_limit/);
    assert.throws(() => codexReceipts([...events, response({ type: 'function_call', name: 'exec_command' })],
        id, cwd, Error), /tools_disallowed/);
});
