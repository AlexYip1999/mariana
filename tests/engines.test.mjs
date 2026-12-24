import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveEngine } from '../source/integrations/connectors/bridge/engines.mjs';

function fixture(t) {
    const previous = process.env;
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'Mariana ACP ')));
    process.env = {
        MARIANA_ACP_ROOT: root,
        OPENAI_API_KEY: 'for codex', ANTHROPIC_API_KEY: 'for claude', DEEPSEEK_API_KEY: 'for dsh',
        NODE_OPTIONS: '--inspect', OTHER_SECRET: 'private', DSH_PERMISSION_MODE: 'workspace-write',
        CODEX_PATH: 'codex.cmd', CLAUDE_CODE_EXECUTABLE: 'claude.cmd',
    };
    t.after(() => {
        process.env = previous;
        rmSync(root, { recursive: true, force: true });
    });
    return (name, bin) => {
        const dir = path.join(root, 'node_modules', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, bin }));
        const entry = path.join(dir, 'engine.js');
        writeFileSync(entry, 'throw new Error("do not execute during resolution");');
        return entry;
    };
}

test('resolve installed ACP package bins without invoking them or loading shell shims', t => {
    const install = fixture(t);
    const codex = install('@agentclientprotocol/codex-acp', { 'codex-acp': './engine.js' });
    const claude = install('@agentclientprotocol/claude-agent-acp', 'engine.js');
    const dsh = install('@deepseek-ai/dsh', { dsh: 'engine.js' });
    assert.deepEqual(resolveEngine('codex'), {
        command: process.execPath, args: [codex], env: { OPENAI_API_KEY: 'for codex' },
    });
    assert.deepEqual(resolveEngine('claude-code'), {
        command: process.execPath, args: [claude], env: { ANTHROPIC_API_KEY: 'for claude' },
    });
    assert.deepEqual(resolveEngine('dsh'), {
        command: process.execPath, args: [dsh, '--profile', 'acp'],
        env: { DEEPSEEK_API_KEY: 'for dsh', DSH_PERMISSION_MODE: 'read-only' },
    });
});

test('explicit absolute engine binaries are passed only to the requested engine', t => {
    const install = fixture(t);
    const entry = install('@agentclientprotocol/codex-acp', 'engine.js');
    install('@agentclientprotocol/claude-agent-acp', 'engine.js');
    const binary = realpathSync(process.execPath);
    process.env.MARIANA_CODEX_PATH = binary;
    process.env.MARIANA_CLAUDE_PATH = binary;
    process.env.MARIANA_DSH_PATH = binary;
    assert.equal(resolveEngine('codex').env.CODEX_PATH, binary);
    assert.equal(resolveEngine('codex').env.CLAUDE_CODE_EXECUTABLE, undefined);
    assert.equal(resolveEngine('claude-code').env.CLAUDE_CODE_EXECUTABLE, binary);
    assert.equal(resolveEngine('claude-code').env.CODEX_PATH, undefined);
    assert.equal(resolveEngine('dsh').command, binary);
    assert.deepEqual(resolveEngine('dsh').args, ['--profile', 'acp']);
    process.env.MARIANA_DSH_PATH = entry;
    assert.deepEqual(resolveEngine('dsh').args, [entry, '--profile', 'acp']);
});

test('unknown engines, relative paths and missing installations fail closed', t => {
    fixture(t);
    for (const name of ['codex --help', '../dsh', 'toString', '__proto__', 'claude', undefined]) {
        assert.throws(() => resolveEngine(name), /Unknown ACP engine/);
    }
    assert.throws(() => resolveEngine('codex'), /Missing/);
    process.env.MARIANA_ACP_ROOT = '.';
    assert.throws(() => resolveEngine('codex'), /must be absolute/);
    process.env.MARIANA_DSH_PATH = 'dsh.js';
    assert.throws(() => resolveEngine('dsh'), /MARIANA_DSH_PATH/);
});

test('a package bin cannot escape the resolved installation directory', t => {
    const install = fixture(t);
    install('@agentclientprotocol/codex-acp', '../claude-agent-acp/engine.js');
    install('@agentclientprotocol/claude-agent-acp', 'engine.js');
    assert.throws(() => resolveEngine('codex'), /Invalid ACP package entry/);
});

test('Windows rejects drive-relative paths and command scripts', { skip: process.platform !== 'win32' }, t => {
    fixture(t);
    process.env.MARIANA_DSH_PATH = '\\ambiguous.exe';
    assert.throws(() => resolveEngine('dsh'), /absolute path/);
    process.env.MARIANA_DSH_PATH = path.join(process.env.MARIANA_ACP_ROOT, 'launcher.cmd');
    writeFileSync(process.env.MARIANA_DSH_PATH, '');
    assert.throws(() => resolveEngine('dsh'), /native executable/);
});

// A synthetic adapter echoes the selected ID. Any session/prompt before a
// successful selection would incorrectly return success in the failure cases.
function adapter(name) {
    const assert = require('node:assert/strict');
    const send = packet => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }));
    const sessionId = 'isolated';
    const claude = name.includes('claude');
    const codex = name.includes('codex');
    let selected = 'WRONG_DEFAULT';
    const choices = claude ? ['local[1m]', 'drift', 'forbidden'] : ['["vendor","flash"]'];
    const option = { id: 'choice', category: 'model', type: 'select', currentValue: selected,
        options: [{ group: 'group', options: choices.map(value => ({ value })) }] };
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { method, params, id } = JSON.parse(line);
        if (method === 'initialize') {
            send({ id, result: { protocolVersion: 1, agentInfo: { name } } });
        } else if (method === 'session/new') {
            if (claude) {
                const options = params._meta.claudeCode.options;
                assert.equal(options.model, process.env.ANTHROPIC_MODEL);
                assert.deepEqual(options.tools, []);
                assert.equal(options.allowDangerouslySkipPermissions, false);
            } else {
                assert.equal(params._meta, undefined);
                assert.equal(process.env.ANTHROPIC_MODEL, undefined);
            }
            const legacyPicker = codex || (claude && process.env.ANTHROPIC_MODEL === 'baseline');
            send({ id, result: legacyPicker ? { sessionId, models: { availableModels: [
                { modelId: 'baseline' }, { modelId: 'review[low]' },
            ] } } : { sessionId, configOptions: [option] } });
        } else if (method === 'session/set_model') {
            selected = params.modelId;
            send({ id, result: {} });
        } else if (method === 'session/set_config_option') {
            assert.equal(params.configId, 'choice');
            if (claude) assert.equal(params.value, process.env.ANTHROPIC_MODEL);
            if (params.value === 'forbidden') return send({ id, error: { code: -32602, message: 'PRIVATE' } });
            if (params.value !== 'drift') selected = params.value;
            send({ id, result: { configOptions: [{ ...option, currentValue: selected }] } });
        } else if (method === 'session/prompt') {
            assert.equal(params.prompt[0].text, 'synthetic');
            send({ method: 'session/update', params: { sessionId, update: {
                sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: selected },
            } } });
            send({ id, result: { stopReason: 'end_turn' } });
        } else assert.fail(method);
    });
}

const bridge = fileURLToPath(new URL('../source/integrations/connectors/bridge/bridge.mjs', import.meta.url));
function request(env, engine, model, nativeTeam = false) {
    const child = spawnSync(process.execPath, [bridge], {
        env, timeout: 10000, encoding: 'utf8', windowsHide: true, shell: false,
        input: JSON.stringify({ operation: 'execute', engine, input: 'synthetic', model, nativeTeam }),
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    return JSON.parse(child.stdout);
}

test('profile models override defaults in isolated ACP sessions and require advertised, effective IDs', t => {
    const systemRoot = process.env.SystemRoot;
    const install = fixture(t);
    for (const name of ['@agentclientprotocol/codex-acp', '@agentclientprotocol/claude-agent-acp', '@deepseek-ai/dsh']) {
        const bin = install(name, 'engine.js');
        const identity = name.includes('dsh') ? 'deepseek-harness-acp' : name;
        writeFileSync(bin, '(' + adapter.toString() + ')(' + JSON.stringify(identity) + ');');
    }
    const env = { SystemRoot: systemRoot, MARIANA_ACP_ROOT: process.env.MARIANA_ACP_ROOT,
        MARIANA_CODEX_MODEL: 'baseline', MARIANA_CLAUDE_MODEL: 'not-selected', MARIANA_DSH_MODEL: 'not-selected' };
    const ok = text => ({ ok: true, text });
    assert.deepEqual(request(env, 'codex', 'review[low]'), ok('review[low]'));
    assert.deepEqual(request(env, 'codex'), ok('baseline'));
    assert.deepEqual(request(env, 'dsh', 'vendor/flash'), ok('["vendor","flash"]'));
    assert.deepEqual(request(env, 'claude-code', 'local[1m]'), ok('local[1m]'));
    assert.deepEqual(request(env, 'claude-code', 'baseline'), ok('baseline'));
    for (const [engine, model] of [['codex', 'other'], ['dsh', 'flash'], ['dsh', 'other/flash'],
        ['claude-code', 'unknown'], ['claude-code', 'drift'], ['claude-code', 'forbidden']]) {
        assert.deepEqual(request(env, engine, model), { ok: false, code: 'model_unavailable' });
    }
});

test('reject hostile profile model IDs before resolving ordinary or native binaries', () => {
    for (const model of ['--help', 'a b', 'm\n', 'm&unsafe', '', 'v'.repeat(129), { id: 'model' }, null]) {
        for (const nativeTeam of [false, true]) {
            const env = { SystemRoot: process.env.SystemRoot, MARIANA_ACP_ROOT: '.', MARIANA_CODEX_PATH: '.' };
            assert.deepEqual(request(env, 'codex', model, nativeTeam), { ok: false, code: 'model_unavailable' });
        }
    }
});
