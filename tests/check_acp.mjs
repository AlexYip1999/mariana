import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exe = process.argv[2];
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'Mariana ACP 离线 ')));
const env = { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
    MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: root };
const run = (args, input = '', extra = {}) => {
    const child = spawnSync(exe, args, { env: { ...env, ...extra }, cwd: root, input,
        encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /NEVER_FORWARD|private|intermediate/);
    return child;
};

try {
    for (const name of ['@agentclientprotocol/codex-acp', '@agentclientprotocol/claude-agent-acp', '@deepseek-ai/dsh']) {
        const dir = path.join(root, 'node_modules', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }));
        const entry = path.join(dir, 'index.mjs');
        copyFileSync(new URL('fixtures/acp-adapter.mjs', import.meta.url), entry);
        if (name === '@deepseek-ai/dsh') env.MARIANA_DSH_PATH = entry;
    }
    const roster = fileURLToPath(new URL('../resources/acp-team.json', import.meta.url));
    const team = run(['--team', roster]);
    assert.equal(team.status, 0, team.stdout + team.stderr);
    assert.match(team.stdout, /synthetic handoff complete/);
    for (const name of ['codex', 'claude-code', 'dsh']) {
        const probe = run(['--probe', name]);
        assert.equal(probe.status, 0, probe.stderr);
        const text = '你好 "quoted" & %USERPROFILE% \r\n\x1a' + 'z'.repeat(80000);
        const echo = run(['--run', name], text, { MARIANA_CODEX_MODEL: 'test-model' });
        assert.equal(echo.status, 0, echo.stderr);
        assert.equal(echo.stdout.trim(), text);
    }
    const unavailable = run(['--run', 'codex'], 'abc', { MARIANA_CODEX_MODEL: 'does-not-exist' });
    assert.match(unavailable.stderr, /model_unavailable/);
    assert.notEqual(run(['--run', 'unknown'], 'abc').status, 0);
    assert.notEqual(run(['--run', 'codex'], 'z'.repeat(128001)).status, 0);
    for (const [input, error] of Object.entries({ credential: 'authentication_required', cancelled: 'cancelled',
        max_tokens: 'incomplete_turn', unmarked: 'engine_error', permission: 'tools_disallowed',
        tool: 'tools_disallowed', disconnect: 'disconnected', invalid: 'protocol_error' })) {
        const failed = run(['--run', 'codex'], input);
        assert.notEqual(failed.status, 0);
        assert.ok(failed.stderr.includes(error), failed.stderr);
    }
    const dir = name => path.join(root, 'node_modules', name);
    const qa = '@agentclientprotocol/codex-acp';
    const lead = '@agentclientprotocol/claude-agent-acp';
    for (const name of [qa, lead]) {
        writeFileSync(path.join(dir(name), 'package.json'),
            JSON.stringify({ name, bin: 'index.mjs', badEvidence: name === qa, track: true }));
    }
    assert.notEqual(run(['--team', roster]).status, 0);
    assert.ok(existsSync(path.join(dir(qa), 'called')));
    assert.ok(!existsSync(path.join(dir(lead), 'called')));
    console.log('Offline ACP checks passed');
} finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
