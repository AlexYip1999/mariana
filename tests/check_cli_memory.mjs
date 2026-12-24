import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Exercise the real CLI, transport and JSONL across process boundaries.
// The mock answers never echo a fact back into the conversation history.
const cli = path.resolve(process.argv[2]);
const execute = promisify(execFile);
const cwd = await mkdtemp(path.join(tmpdir(), 'mariana-cli-recall-'));
const requests = [];
const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')).messages);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
});

async function session(...lines) {
    const result = execute(cli, ['--config', 'mock.json', '--memory', 'facts.jsonl'], {
        cwd, windowsHide: true, timeout: 10000,
        env: { SystemRoot: process.env.SystemRoot, MARIANA_TEST_KEY: 'test-only' },
    });
    result.child.stdin.end([...lines, '/exit', ''].join('\n'));
    const { stderr } = await result;
    assert.equal(stderr, '');
}

try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await mkdir(path.join(cwd, 'other'));
    await writeFile(path.join(cwd, 'mock.json'), JSON.stringify({
        endpoint: 'http://127.0.0.1:' + server.address().port + '/chat/completions',
        api_key_env: 'MARIANA_TEST_KEY', timeout_ms: 3000,
    }));
    await session('/memory add 张三的电话是 13800001111', '/memory add 李四的电话是 13900002222');
    await session('能帮我检查 CLI 版本吗', '张三的电话是多少', '/workspace other', '请问张三的电话是多少？', 'CLI');
    await session('/memory clear', '张三的电话是多少');
    assert.equal(requests.length, 5);
    for (const [i, messages] of requests.entries()) {
        const payload = JSON.stringify(messages);
        const related = i === 1 || i === 2;
        assert.equal(payload.includes('<memory>'), related, 'memory present on request ' + i);
        assert.equal(payload.includes('13800001111'), related, 'requested fact on request ' + i);
        assert.ok(!payload.includes('13900002222'), 'unrelated fact on request ' + i);
    }
} finally {
    server.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
}
