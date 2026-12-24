import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'Mariana CLI 离线 ')));
const env = { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
    MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: root };
const teamTask = '校验交付 draft with spaces';
const run = commands => {
    const input = ['/plan acp team.json', '/team create demo acp team.json',
        '/dispatch order-1 verify ' + teamTask, '/status order-1', ...commands, '/exit', ''].join('\n');
    const result = spawnSync(process.argv[2], ['--team'], { input, env, cwd: root,
        encoding: 'utf8', timeout: 40000, windowsHide: true, shell: false });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /agent qa engine=codex/);
    assert.match(result.stdout, /task=order-1 stage=waiting/);
    return result.stdout;
};

try {
    copyFileSync(new URL('../resources/acp-team.json', import.meta.url), path.join(root, 'team.json'));
    const logs = [];
    for (const name of ['@agentclientprotocol/codex-acp', '@agentclientprotocol/claude-agent-acp', '@deepseek-ai/dsh']) {
        const dir = path.join(root, 'node_modules', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, teamTask, bin: 'index.mjs' }));
        const entry = path.join(dir, 'index.mjs');
        copyFileSync(new URL('fixtures/acp-adapter.mjs', import.meta.url), entry);
        if (name === '@deepseek-ai/dsh') env.MARIANA_DSH_PATH = entry;
        logs.push(path.join(dir, 'activity'));
    }
    // Planning, activation and unrelated capabilities must not launch even a probe.
    const waiting = run(['/event available qa unrelated', '/wait 30000', '/status order-1', '/cancel order-1']);
    assert.match(waiting, /method=unrelated[\s\S]*task=order-1 stage=waiting/);
    for (const log of logs) assert.equal(existsSync(log), false);

    const complete = run(['/event available qa verify', '/wait 30000', '/status order-1']);
    assert.match(complete, /task=order-1 stage=done[\s\S]*result="delivered"/);
    assert.deepEqual(logs.map(log => readFileSync(log, 'utf8')),
        ['started\nverify\n', 'started\nreview\n', 'started\nbuild\n']);
    console.log('Team CLI ACP handoff passed');
} finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
