import { spawn } from 'node:child_process';
import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const instructions = [
    'Use native collaboration. Invoke spawn_agent exactly twice, with two different task names.',
    'One child should solve the task and one should independently check the answer against the requirements.',
    'Give each only the minimum text needed. Each child must return a short answer and must not delegate.',
    'Wait until BOTH child agents have sent their final answers. Use their work in your response.',
    'Use only the collaboration tools. No files, shell commands, browsing, external tools or other actions.',
    'Your final message must be exactly the JSON requested below. Never include coordination details.',
].join(' ');

// Newer Codex builds emit only a wait item on stdout. The corresponding
// response items are in this exact CLI run's rollout, not in its final prose.
function tracker(thread, cwd, Failure, progress) {
    const fail = () => { throw new Failure('native_unverified'); };
    const calls = new Set(), replies = new Set(), workers = new Set(), completed = new Set();
    let verified = false;
    function accept(row) {
        if (!verified) {
            const meta = row?.payload;
            if (row?.type !== 'session_meta' || meta?.id !== thread || typeof meta.cwd !== 'string' ||
                path.relative(cwd, meta.cwd) !== '') fail();
            verified = true;
            return;
        }
        if (row.type !== 'response_item') return;
        const item = row.payload;
        if (item.type === 'function_call') {
            if (item.namespace !== 'collaboration' || !['spawn_agent', 'wait_agent', 'list_agents', 'close_agent',
                'send_message'].includes(item.name)) throw new Failure('tools_disallowed');
            if (item.name === 'spawn_agent') {
                if (!item.call_id || calls.has(item.call_id)) fail();
                calls.add(item.call_id);
                if (calls.size > 2) throw new Failure('native_limit');
            }
        } else if (item.type === 'function_call_output' && calls.has(item.call_id)) {
            if (replies.has(item.call_id)) fail();
            replies.add(item.call_id);
            let child;
            try { child = JSON.parse(item.output).task_name; } catch { fail(); }
            if (typeof child !== 'string' || !/^\/root\/[a-zA-Z0-9_-]{1,128}$/.test(child) || workers.has(child)) fail();
            workers.add(child);
            progress?.('started', thread + ':' + child);
        } else if (item.type === 'agent_message' && item.recipient === '/root' && workers.has(item.author)) {
            const source = item.internal_chat_message_metadata_passthrough?.content_item_metadata?.[0]?.provenance;
            if (source?.type !== 'tool' || source.namespace !== 'collaboration' || row.metadata?.client_authored !== false) fail();
            const text = item.content?.[0]?.text;
            const prefix = 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: ' + item.author + '\nPayload:\n';
            if (typeof text === 'string' && text.startsWith(prefix) && text.slice(prefix.length).trim()) {
                if (completed.has(item.author)) fail();
                completed.add(item.author);
                progress?.('reported', thread + ':' + item.author);
            }
        } else if (item.type.endsWith('_call') && item.type !== 'function_call') throw new Failure('tools_disallowed');
    }
    function finish() {
        if (calls.size !== 2 || replies.size !== 2 || completed.size !== 2) fail();
        return [...completed].map(name => thread + ':' + name);
    }
    return { accept, finish };
}

export function codexReceipts(rows, thread, cwd, Failure, progress) {
    const state = tracker(thread, cwd, Failure, progress);
    for (const row of rows) state.accept(row);
    return state.finish();
}

const maxRollout = 4_000_000;
async function rollout(thread, start, home, Failure) {
    if (!uuid.test(thread) || !path.isAbsolute(home)) throw new Failure('native_unverified');
    const days = new Set([start, new Date()].flatMap(date => [
        date.toISOString().slice(0, 10),
        [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-'),
    ]));
    for (const day of days) {
        const folder = path.join(home, 'sessions', ...day.split('-'));
        const names = await readdir(folder).catch(() => []);
        const file = names.find(name => name.startsWith('rollout-') && name.endsWith('-' + thread + '.jsonl'));
        if (!file) continue;
        const target = path.join(folder, file);
        const stat = await lstat(target);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxRollout) throw new Failure('native_limit');
        return { target, stat };
    }
}

async function receipts(thread, start, home, Failure, progress) {
    const file = await rollout(thread, start, home, Failure);
    if (!file) throw new Failure('native_unverified');
    const data = await readFile(file.target, 'utf8');
    return codexReceipts(data.trim().split('\n').map(line => JSON.parse(line)), thread, process.cwd(), Failure, progress);
}

// Follow only the rollout selected by this invocation's thread.started.
// The CLI may buffer writes or split UTF-8 across them. Consume complete
// lines only, keeping a byte offset rather than reparsing the whole session.
function follow(thread, start, home, Failure, progress) {
    const state = tracker(thread, process.cwd(), Failure, progress);
    let handle, timer, stopped = false, offset = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let tail = '';
    async function poll() {
        if (!handle) {
            const file = await rollout(thread, start, home, Failure);
            if (!file) return;
            handle = await open(file.target, 'r');
            const stat = await handle.stat();
            if (!stat.isFile() || stat.ino !== file.stat.ino || stat.dev !== file.stat.dev) throw new Failure('native_unverified');
        }
        const { size, nlink } = await handle.stat();
        if (size < offset || size > maxRollout || nlink !== 1) throw new Failure('native_limit');
        if (size === offset) return;
        const chunk = Buffer.alloc(size - offset);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        offset += bytesRead;
        const lines = (tail + decoder.decode(chunk.subarray(0, bytesRead), { stream: true })).split('\n');
        tail = lines.pop();
        for (const line of lines) state.accept(JSON.parse(line));
    }
    async function observe() {
        try { await poll(); } catch { return; } // Only the final reread can authorize delivery.
        if (!stopped) timer = setTimeout(() => { pending = observe(); }, 150);
    }
    let pending = observe();
    return async () => {
        stopped = true;
        clearTimeout(timer);
        await pending;
        await handle?.close().catch(() => {});
    };
}

export async function runCodex({ input, model: selected, spec, proof, Failure, progress }) {
    const model = selected ?? process.env.MARIANA_NATIVE_CODEX_MODEL ?? process.env.MARIANA_CODEX_MODEL;
    const args = [...spec.args, 'exec', '--json', '--ignore-user-config', '--sandbox', 'read-only',
        '--skip-git-repo-check', '--enable', 'multi_agent', '--enable', 'skip_host_skill_discovery',
        '--disable', 'shell_tool', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps',
        '--disable', 'image_generation', '-c', 'web_search="disabled"', '-c', 'agents.max_depth=1',
        '-c', 'agents.max_threads=3', '-c', 'suppress_unstable_features_warning=true'];
    if (model) {
        const parsed = /^([a-z0-9][a-z0-9._:/+-]*)(?:\[(minimal|low|medium|high|xhigh)\])?$/i.exec(model);
        if (!parsed) throw new Failure('model_unavailable');
        args.push('-m', parsed[1]);
        if (parsed[2]) args.push('-c', 'model_reasoning_effort="' + parsed[2] + '"');
    }
    const start = new Date();
    const cli = spawn(spec.command, [...args, '-'], {
        env: spec.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const exit = new Promise(resolve => {
        cli.once('error', () => resolve(-1));
        cli.once('close', code => resolve(code));
    });
    cli.stdin.on('error', () => {});
    cli.stdin.end(instructions + '\n\n' + input);
    const home = spec.env.CODEX_HOME ?? path.join(homedir(), '.codex');
    let text, thread, stop, done = false, size = 0, buffer = '';
    try {
        cli.stdout.setEncoding('utf8');
        for await (const chunk of cli.stdout) {
            size += Buffer.byteLength(chunk);
            if (size > 2_000_000) throw new Failure('native_limit');
            buffer += chunk;
            let end;
            while ((end = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, end).trim();
                buffer = buffer.slice(end + 1);
                if (!line) continue;
                const event = JSON.parse(line);
                if (event.type === 'thread.started') {
                    if (thread || !uuid.test(event.thread_id)) throw new Failure('native_unverified');
                    thread = event.thread_id;
                    if (progress) stop = follow(thread, start, home, Failure, progress);
                }
                if (event.type === 'turn.completed') done = true;
                if (event.type === 'turn.failed' || event.type === 'error') throw new Failure('native_failed');
                const item = event.item;
                if (!item) continue;
                if (!['collab_tool_call', 'agent_message', 'reasoning', 'error', 'todo_list'].includes(item.type)) {
                    throw new Failure('tools_disallowed');
                }
                if (item.type === 'agent_message' && event.type === 'item.completed') text = item.text;
            }
        }
        if (await exit !== 0 || !done || !thread || !text || buffer.trim()) throw new Failure('native_failed');
        await stop?.();
        stop = undefined;
        // Revalidate the full transcript even if every event was already
        // observed. The bridge deduplicates events from this last pass.
        const ids = await receipts(thread, start, home, Failure, progress);
        return { text, nativeTeam: proof(ids) };
    } finally {
        if (cli.exitCode === null) cli.kill();
        await stop?.();
    }
}
