import { createHash, randomBytes } from 'node:crypto';
import { createServer as createPipe } from 'node:net';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openHost, RequestError } from './native.mjs';
import { SubmissionConflict } from './project-history.mjs';
import { ResourceError } from './resources.mjs';
import { createService } from './service.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const binary = process.platform === 'win32' ? 'agent-hub-host.exe' : 'agent-hub-host';
const assets = new Map([
    ['/', ['index.html', 'text/html']],
    ['/ui.mjs', ['ui.mjs', 'text/javascript']],
    ['/studio.mjs', ['studio.mjs', 'text/javascript']],
    ['/mark.svg', ['mark.svg', 'image/svg+xml']],
    ['/style.css', ['style.css', 'text/css']],
]);

// Serve only the compiled entry and Vite's flat hashed JS/CSS assets. Never expose
// source files, package metadata, maps, or arbitrary filesystem paths to the browser.
async function workbench(res, key, token) {
    const entry = key === '/' || key === '/workbench/';
    if (!entry && !/^\/workbench\/assets\/[\w-]+\.(js|css)$/.test(key)) return false;
    const file = entry ? 'index.html' : key.slice('/workbench/'.length);
    try {
        const content = await readFile(new URL('./workbench/dist/' + file, import.meta.url), 'utf8');
        const type = entry ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css';
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        res.end(entry ? content.replace('HUB_TOKEN', token) : content);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // Preserve the standalone flow and resource manager for source-only checkouts.
        if (key !== '/workbench/') return false;
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<title>Mariana Hub</title><h2>请先构建统一工作台</h2><pre>npm --prefix apps/hub run build</pre><a href="/">打开基础管理界面</a>');
    }
    return true;
}

function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}

// Fetch streaming keeps the Hub token in a header, never a URL. A reader
// holds no slot in the serialized command queue. Each frame is a complete
// timeline prefix, so backpressure only needs one pending frame per order.
function streamProgress(res, service, streams, watch) {
    if (streams.size >= 32) return json(res, 429, { ok: false, error: '进度连接数已达上限。' });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    res.flushHeaders();
    streams.add(res);
    const latest = new Map();
    let blocked = false;
    function flush() {
        for (const [id, frame] of latest) {
            latest.delete(id);
            if (!res.write(JSON.stringify(frame) + '\n')) {
                blocked = true;
                return;
            }
        }
        blocked = false;
    }
    res.on('drain', flush);
    const unsubscribe = service.subscribeProgress(frame => {
        if (res.destroyed || res.writableEnded) return;
        latest.set(frame.progressId ?? frame.sync, frame);
        if (!blocked) flush();
        // Up to four runs with eight orders each, plus two sync hints.
        if (latest.size > 34) res.destroy();
    }, watch);
    const heartbeat = setInterval(() => {
        if (blocked) res.destroy();
        else blocked = !res.write('\n');
    }, 15000);
    res.on('error', () => res.destroy());
    res.once('close', () => {
        clearInterval(heartbeat);
        streams.delete(res);
        unsubscribe();
    });
}

async function body(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 256 * 1024) throw new RequestError('请求超过 256 KiB。');
        chunks.push(chunk);
    }
    try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof value?.op === 'string') return value;
    } catch { /* Reject invalid requests without echoing the input. */ }
    throw new RequestError('请提供有效的 JSON 操作。');
}

// On Windows, an OS-owned pipe guards one writer per store across Desktop,
// standalone Web and different port choices. No files survive a crashed owner.
async function lockStore(dataDir) {
    if (process.platform !== 'win32') return () => {};
    const id = createHash('sha256').update(path.resolve(dataDir).toLowerCase()).digest('hex');
    const pipe = createPipe(socket => socket.destroy());
    await new Promise((resolve, reject) => {
        pipe.once('error', reject);
        pipe.listen('\\\\.\\pipe\\mariana-hub-' + id, resolve);
    });
    return () => new Promise(resolve => pipe.close(resolve));
}

export async function startHub({
    home = os.homedir(), port = 4317,
    dataDir = process.env.MARIANA_HUB_DATA || path.join(home, '.mariana', 'hub'),
    executable = process.env.MARIANA_HUB_HOST || path.join(root, 'build', 'vs2022', 'bin', 'Debug', binary),
} = {}) {
    const unlock = await lockStore(dataDir);
    let host;
    try { host = openHost(executable); }
    catch (error) { await unlock(); throw error; }
    const token = randomBytes(32).toString('hex');
    const streams = new Set();
    let service;
    let authority;
    const server = http.createServer({ requestTimeout: 15000 }, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        try {
            if (req.headers.host !== authority) return json(res, 403, { ok: false, error: 'Host denied' });
            if (req.method === 'GET' && await workbench(res, req.url, token)) return;
            if (req.method === 'GET' && assets.has(req.url)) {
                const [file, mime] = assets.get(req.url);
                const content = await readFile(new URL('./public/' + file, import.meta.url), 'utf8');
                res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
                res.end(req.url === '/' ? content.replace('HUB_TOKEN', token) : content);
                return;
            }
            if (req.method !== 'POST' || !['/api', '/progress'].includes(req.url)) return json(res, 404, { ok: false, error: 'Not found' });
            if (req.headers.origin !== 'http://' + authority || req.headers['x-hub-token'] !== token ||
                req.headers['content-type']?.split(';')[0] !== 'application/json') {
                return json(res, 403, { ok: false, error: '请从本机 Hub 页面发起操作，服务重启后请刷新。' });
            }
            const input = await body(req);
            if (req.url === '/progress') {
                if (input.op !== 'progress') throw new RequestError('未知进度操作。');
                return streamProgress(res, service, streams, input.watch === true);
            }
            if (input.op === 'project.tick') throw new RequestError('未知操作。');
            json(res, 200, { ok: true, data: await service(input) });
        } catch (error) {
            if (error instanceof SubmissionConflict) return json(res, 409, { ok: false, error: error.message });
            const known = error instanceof RequestError || error instanceof ResourceError;
            json(res, known ? 400 : 500, { ok: false, error: known ? error.message : '本地操作失败，请检查数据目录和执行宿主。' });
        }
    });
    try {
        service = await createService({ home, dataDir, host });
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', resolve);
        });
        authority = '127.0.0.1:' + server.address().port;
    } catch (error) {
        await host.close();
        await unlock();
        throw error;
    }
    // Collect completed work even when every browser tab has been closed.
    let polling = false;
    const timer = setInterval(async () => {
        if (polling) return;
        polling = true;
        try { await service({ op: 'project.tick' }); }
        catch { /* The next tick retries. The client can request the same state through project.list. */ }
        finally { polling = false; }
    }, 450);
    let closing;
    async function shutdown() {
        clearInterval(timer);
        for (const res of streams) res.end();
        await new Promise(resolve => {
            // Chromium may hold speculative sockets which never issue an HTTP
            // request. Drain accepted work, but don't wait for their timeout.
            const timeout = setTimeout(() => server.closeAllConnections(), 1500);
            server.close(() => { clearTimeout(timeout); resolve(); });
        });
        await service.drain();
        await host.close();
        await unlock();
    }
    return {
        url: 'http://' + authority,
        subscribe: listener => service.subscribeProgress(listener, true),
        unfinished: service.unfinished,
        teamDefinition: service.teamDefinition,
        async hasChat(id) {
            const { chats } = await service({ op: 'chat.list' });
            return chats.some(chat => chat.id === id);
        },
        async activity() {
            const [project, chat, sequence] = await Promise.allSettled([
                service({ op: 'project.list' }), service({ op: 'chat.list' }), service.sequenceActivity(),
            ]);
            const projects = project.value?.projects ?? [];
            const chats = chat.value?.chats ?? [];
            return {
                hostOnline: host.isAlive(),
                incomplete: [project, chat, sequence].some(item => item.status === 'rejected'),
                sequential: sequence.value?.length ?? 0,
                orders: sequence.value ?? [],
                startedTeams: service.startedTeams(),
                tasks: projects.flatMap(p => p.tasks.map(t => ({ id: t.id, stage: t.stage, name: p.name, title: t.text.slice(0, 60) }))),
                replies: chats.flatMap(c => {
                    const m = c.messages.at(-1);
                    return m?.role === 'assistant' ? [{ id: m.id, stage: m.status, chatId: c.id, name: c.title ?? c.name }] : [];
                }),
            };
        },
        close() { return closing ??= shutdown(); },
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const hub = await startHub({ port: Number(process.env.MARIANA_HUB_PORT ?? 4317) });
        console.log('Mariana Hub  ' + hub.url);
        process.once('SIGINT', hub.close);
        process.once('SIGTERM', hub.close);
    } catch (error) {
        console.error('Hub 启动失败。请检查 agent-hub-host、数据目录与本地端口。', error.message);
        process.exitCode = 1;
    }
}
