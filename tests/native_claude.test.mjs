import assert from 'node:assert/strict';
import test from 'node:test';
import { runClaude } from '../source/integrations/connectors/bridge/native-claude.mjs';

class Failure extends Error {}
const proof = children => ({ children });
// Play the CLI envelope through a real child pipe, including the Task/Agent
// spelling difference in Claude Code 2.1.323. No external adapter or model.
const fixture = `
    import assert from 'node:assert/strict';
    const argv = process.argv.slice(1);
    const opt = name => argv[argv.indexOf(name) + 1];
    assert.ok(!argv.join(' ').includes('PRIVATE'));
    assert.ok(!argv.some(a => a.includes('bypass') || a.includes('dangerously-')));
    assert.equal(opt('--permission-mode'), 'dontAsk');
    assert.equal(opt('--tools'), 'Agent');
    assert.equal(opt('--allowedTools'), 'Agent');
    assert.equal(opt('--setting-sources'), 'user');
    assert.equal(opt('--output-format'), 'stream-json');
    assert.equal(JSON.parse(opt('--settings')).disableAllHooks, true);
    assert.equal(process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '1');
    assert.equal(process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '2');
    assert.ok(argv.includes('--strict-mcp-config') && argv.includes('--no-session-persistence'));
    const agents = JSON.parse(opt('--agents'));
    assert.deepEqual(agents[opt('--agent')].tools, ['Agent(mariana-a, mariana-b)']);
    for (const name of ['mariana-a', 'mariana-b']) assert.deepEqual(agents[name].tools, []);
    if (argv.includes('--model')) {
        assert.equal(JSON.parse(opt('--settings')).env.CLAUDE_CODE_SUBAGENT_MODEL, opt('--model'));
        assert.equal(process.env.CLAUDE_CODE_SUBAGENT_MODEL, opt('--model'));
    }
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) input += part;
    const { frames, exit, raw, model } = JSON.parse(input);
    if (model) assert.equal(opt('--model'), model);
    process.stderr.write('PRIVATE_DIAGNOSTIC');
    process.stdout.write(raw ?? frames.map(row => JSON.stringify({session_id: 'session', ...row})).join('\\r\\n'));
    process.exitCode = exit;
`;
function run(frames, { exit = 0, raw, model, progress } = {}) {
    return runClaude({
        input: JSON.stringify({ frames, exit, raw, model, context: 'PRIVATE' }), model, proof, Failure, progress,
        spec: { command: process.execPath, args: ['--input-type=module', '-e', fixture, '--'], env: {} },
    });
}
const event = (type, block, extra) => ({ type, message: { content: [block] }, parent_tool_use_id: null, ...extra });
function turn() {
    const launch = n => event('assistant', {
        type: 'tool_use', name: 'Agent', id: 'call-' + n, input: { subagent_type: 'mariana-' + n },
    });
    const start = n => ({
        type: 'system', subtype: 'task_started', task_type: 'local_agent', spawn_depth: 1,
        subagent_type: 'mariana-' + n, tool_use_id: 'call-' + n, task_id: 'agent-' + n,
    });
    const receipt = n => event('user', { type: 'tool_result', tool_use_id: 'call-' + n, content: 'PRIVATE' }, {
        tool_use_result: {
            status: 'completed', agentId: 'agent-' + n, agentType: 'mariana-' + n, totalToolUseCount: 0,
            content: [{ type: 'text', text: 'PRIVATE REPORT' }],
        },
    });
    return [
        { type: 'system', subtype: 'init', tools: ['Task'], agents: ['mariana-lead', 'mariana-a', 'mariana-b'],
            permissionMode: 'dontAsk', mcp_servers: [] },
        launch('a'), start('a'), launch('b'), start('b'),
        event('assistant', { type: 'text', text: 'PRIVATE CHILD' }, { parent_tool_use_id: 'call-b' }),
        receipt('b'), receipt('a'),
        { type: 'result', subtype: 'success', is_error: false, result: '最终交付', permission_denials: [] },
    ];
}
function fails(work, reason) {
    return assert.rejects(work, error => error instanceof Failure && error.message === reason);
}

test('two foreground Claude subagents can finish out of order; only the final answer and verified IDs escape', async () => {
    assert.deepEqual(await run(turn()), { text: '最终交付', nativeTeam: { children: ['agent-a', 'agent-b'] } });
    assert.equal((await run(turn(), { model: 'local-claude[1m]' })).text, '最终交付');
});

test('Claude emits lifecycle transitions in engine order and never promotes an invalid tool result', async () => {
    const updates = [];
    const progress = (...args) => updates.push(args);
    await run(turn(), { progress });
    const starts = [['started', 'agent-a'], ['started', 'agent-b']];
    assert.deepEqual(updates, [...starts, ['reported', 'agent-b'], ['reported', 'agent-a']]);
    updates.length = 0;
    const invalid = turn();
    invalid[6].tool_use_result.agentId = 'agent-a';
    await fails(run(invalid, { progress }), 'native_unverified');
    assert.deepEqual(updates, starts);
});

test('Claude rejects fabricated prose, incomplete, failed, duplicate and mismatched receipts', async () => {
    for (const alter of [
        rows => rows.splice(1, 7, event('assistant', { type: 'text', text: JSON.stringify(rows) })),
        rows => rows.splice(6, 1),
        rows => rows[6].message.content[0].is_error = true,
        rows => rows[6].tool_use_result.status = 'async_launched',
        rows => rows[7].tool_use_result.agentId = 'agent-b',
        rows => rows[7].session_id = 'elsewhere',
        rows => rows[3].message.content[0].input.subagent_type = 'mariana-a',
        rows => delete rows[6].tool_use_result,
    ]) {
        const rows = turn();
        alter(rows);
        await fails(run(rows), 'native_unverified');
    }
});

test('Claude rejects tools, recursion, excess delegates, oversized streams and nonzero CLI exit', async () => {
    for (const alter of [
        rows => rows[0].tools.push('Bash'),
        rows => rows[1].message.content[0].name = 'Read',
        rows => rows[1].message.content[0].input.subagent_type = 'general-purpose',
        rows => rows[5].message.content[0] = rows[1].message.content[0],
        rows => rows[6].tool_use_result.totalToolUseCount++,
        rows => rows[8].permission_denials.push({ tool: 'Bash' }),
    ]) {
        const rows = turn();
        alter(rows);
        await fails(run(rows), 'tools_disallowed');
    }
    const rows = turn();
    rows.splice(5, 0, rows[1]);
    await fails(run(rows), 'native_limit');
    const long = turn();
    long.at(-1).result = '字'.repeat(22000);
    await fails(run(long), 'native_limit');
    await fails(run([], { raw: 'x'.repeat(2_000_001) }), 'native_limit');
    await fails(run([], { raw: 'PRIVATE' }), 'native_failed');
    await fails(run(turn(), { exit: 1 }), 'native_failed');
});

test('Claude reports sanitized gateway errors even when the result subtype is success', async () => {
    for (const [error, code] of [
        ['403 CodeMaker Hub 尚未确认使用协议', 'agreement_required'],
        ['401 Not logged in', 'authentication_required'],
        ['400 model_not_supported', 'model_unavailable'],
        ['unavailable', 'native_failed'],
    ]) {
        await fails(run([{ type: 'result', subtype: 'success', is_error: true, result: error + ' PRIVATE' }]), code);
    }
});
