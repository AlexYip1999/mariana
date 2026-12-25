import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createChats } from '../chats.mjs';
import { startHub } from '../server.mjs';

async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-chat-')));
    const dataDir = path.join(home, 'data');
    const file = path.join(dataDir, 'chats.json');
    let hub;
    t.after(async () => {
        await hub?.close();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
    });
    async function open() {
        await hub?.close();
        hub = await startHub({ home, dataDir, port: 0 });
        const { url } = hub;
        const token = (await (await fetch(url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1];
        return async (op, fields = {}) => {
            const response = await fetch(url + '/api', {
                method: 'POST', body: JSON.stringify({ ...fields, op }),
                headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token },
            });
            const result = await response.json();
            if (!result.ok) throw new Error(result.error);
            return result.data;
        };
    }
    return { open, dataDir, file };
}

test('one durable chat and turn per submission, including concurrent retry, restart and deletion', async t => {
    const { open } = await workspace(t);
    let api = await open();
    const create = { name: '校对', engine: 'offline', requestId: randomUUID() };
    const [a, b] = await Promise.all([api('chat.create', create), api('chat.create', create)]);
    assert.equal(a.chatId, b.chatId);
    assert.equal(b.chats.length, 1);
    const send = { id: a.chatId, text: '再次核对', requestId: randomUUID() };
    await Promise.all([api('chat.send', send), api('chat.send', send)]);
    await assert.rejects(api('chat.send', { ...send, text: '修改' }), /已提交/);
    await assert.rejects(api('chat.create', { ...create, name: '修改' }), /已提交/);
    async function completed(turns) {
        for (let i = 0; i < 80; i++) {
            const { chats: [{ messages }] } = await api('chat.list');
            if (messages.at(-1).status === 'done') {
                assert.equal(messages.length, turns * 2);
                return;
            }
            await delay(30);
        }
        assert.fail('expected completed reply');
    }
    await completed(1);
    api = await open();
    assert.equal((await api('chat.create', create)).chatId, a.chatId);
    assert.equal((await api('chat.send', send)).replayed, true);
    await completed(1);
    await api('chat.send', { ...send, requestId: randomUUID() });
    await completed(2);
    await api('chat.remove', { id: a.chatId });
    api = await open();
    await assert.rejects(api('chat.create', create), /已删除/);
    await assert.rejects(api('chat.send', send), /已删除/);
    assert.equal((await api('chat.list')).chats.length, 0);
});

test('configuration merges independent edits and rejects conflicting changes even across restart', async t => {
    const { open } = await workspace(t);
    const api = await open();
    const base = { name: '校对', instructions: '原稿' };
    const { chatId: id } = await api('chat.create', base);
    await api('chat.configure', { id, base, ...base, instructions: '甲' });
    const other = await open();
    await assert.rejects(other('chat.configure', { id, base, ...base, instructions: '乙' }), /同一项/);
    const { chats: [merged] } = await other('chat.configure', { id, base, ...base, name: '新名称' });
    assert.equal(merged.instructions, '甲');
    assert.equal(merged.name, '新名称');
});

test('a shared profile can chat with its full 8192-byte brief after restart', async t => {
    const { open } = await workspace(t);
    const api = await open();
    const instructions = '岗位'.repeat(1365) + 'OK';
    assert.equal(Buffer.byteLength(instructions), 8192);
    await assert.rejects(api('agent.create', { name: '越界', instructions: instructions + '!' }));
    const { agentId } = await api('agent.create', { name: '审阅', instructions });
    const chat = await api('chat.create', { agentId });
    const run = await open();
    let result = await run('chat.send', { id: chat.chatId, text: '检查职责', agentRevision: chat.chats[0].agentRevision });
    for (let i = 0; i < 40 && result.chats[0].messages.at(-1)?.status === 'running'; i++) {
        await delay(25);
        result = await run('chat.list');
    }
    assert.equal(result.chats[0].instructions, instructions);
    assert.equal(result.chats[0].messages.at(-1).status, 'done');
});

test('native replies survive a restart without moves between personal, team or project histories', async t => {
    const { open, file } = await workspace(t);
    const api = await open();
    const { chatId: a } = await api('chat.create', { name: '助理', engine: 'offline', instructions: '简洁回答' });
    const { chatId: b } = await api('chat.create', { name: '文案', engine: 'offline' });
    assert.ok(a && b && a !== b);
    await api('chat.send', { id: a, text: '你好！\n第二行' });
    await api('chat.send', { id: b, text: 'simulated:另一段文字' });
    // No browser polling. The Hub's periodic tick must collect both replies.
    let saved;
    for (let i = 0; i < 100; i++) {
        saved = JSON.parse(await readFile(file, 'utf8')).chats;
        if (saved.every(chat => chat.messages.at(-1).status === 'done')) break;
        await delay(50);
    }
    for (const chat of saved) {
        const [user, reply] = chat.messages;
        assert.equal(user.role, 'user');
        assert.equal(reply.role, 'assistant');
        assert.equal(user.text, chat.id === a ? '你好！\n第二行' : 'simulated:另一段文字');
        assert.equal(reply.status, 'done');
        assert.match(reply.text, /离线模拟/);
        assert.ok(reply.text.endsWith(user.text));
        assert.notEqual(reply.id, user.id);
    }
    assert.deepEqual((await api('index')).active, []);
    assert.deepEqual((await api('project.list')).projects, []);
    await assert.rejects(api('status', { id: a }));
    await api('chat.configure', { id: a, name: '编剧', instructions: '短句' });
    const reopened = await open();
    const { chats } = await reopened('chat.list');
    assert.deepEqual(chats.find(c => c.id === a), { ...saved.find(c => c.id === a), name: '编剧', title: '编剧', instructions: '短句' });
    assert.deepEqual((await reopened('chat.remove', { id: a })).chats, [saved.find(c => c.id === b)]);
    await assert.rejects(reopened('chat.send', { id: a, text: '已删除' }));
});

test('a disabled engine, invalid messages or exhausted shared capacity cannot start or persist a turn', async t => {
    const { open } = await workspace(t);
    const api = await open();
    await assert.rejects(api('chat.create', { name: ' ' }));
    await assert.rejects(api('chat.create', { name: '错误', engine: 'other' }));
    await assert.rejects(api('chat.create', { name: '错误', instructions: 'x'.repeat(4097) }));
    const { chatId: ext, capabilities } = await api('chat.create', { name: '外部', engine: 'codex' });
    await assert.rejects(api('chat.send', { id: ext, text: '未确认' }));
    if (!capabilities.acp) await assert.rejects(api('chat.send', { id: ext, text: '禁用', confirm: true }));
    const { chatId: id } = await api('chat.create', { name: '离线' });
    await assert.rejects(api('chat.configure', { id, name: '更换', engine: 'dsh' }));
    for (const text of [' ', 'x\0y', '\ud800', '字'.repeat(2731), {}]) {
        await assert.rejects(api('chat.send', { id, text }));
    }
    const { teams } = await api('index');
    for (const key of ['a', 'b']) await api('save', { definition: { ...teams[0], id: key } });
    for (const key of ['a', 'b', 'review', 'studio']) await api('start', { id: key });
    await assert.rejects(api('chat.send', { id, text: '满员' }), /4 个会话/);
    assert.ok((await api('chat.list')).chats.every(c => !c.messages.length));
    await api('stop', { id: 'a' });
    await api('chat.send', { id, text: '释放后发送' });
    assert.equal((await api('index')).active.length, 3);
});

test('chat cancellation, context limits and restart recovery only affect the current turn', async t => {
    const { dataDir, file } = await workspace(t);
    const turns = [];
    let latest;
    const host = { async call(input) {
        if (input.op === 'start') {
            turns.push(input.definition.steps[0].members[0]);
            return;
        }
        if (input.op === 'stop') return;
        if (input.op === 'dispatch') latest = input;
        if (input.op === 'cancel' && latest.text === 'late') throw new Error('already done');
        const stage = input.op === 'cancel' ? 'withdrawn' :
            input.op === 'dispatch' && ['late', 'hold'].includes(latest.text) ? 'running' : 'done';
        return { tasks: [{ id: latest.task, stage, result: 'reply-' + latest.text }] };
    } };
    const open = () => createChats({ dataDir, host, capabilities: { acp: true } }).handle;
    const run = open();
    const { chatId: id } = await run({ op: 'chat.create', name: '助理', engine: 'dsh' });
    const send = text => run({ op: 'chat.send', id, text, confirm: true });
    for (let n = 0; n < 10; n++) await send(String(n));
    await send('hold');
    assert.deepEqual(JSON.parse(turns.at(-1).context).map(r => r.user), ['2', '3', '4', '5', '6', '7', '8', '9']);
    for (const op of ['chat.send', 'chat.remove', 'chat.configure']) {
        await assert.rejects(run({ op, id, text: '不允许', name: '不允许', confirm: true }));
    }
    const cancel = { op: 'chat.cancel', id };
    const previous = (await run(cancel)).chats[0].messages.at(-1);
    assert.equal(previous.status, 'cancelled');
    const current = (await send('hold')).chats[0].messages.at(-1);
    // A stale tab trying to stop the previous reply must leave this turn running.
    for (const replyId of [previous.id, null, '']) {
        await assert.rejects(run({ ...cancel, replyId }), /回复已变化/);
    }
    assert.equal((await run({ ...cancel, replyId: current.id })).chats[0].messages.at(-1).status, 'cancelled');
    await send('late');
    assert.equal((await run(cancel)).chats[0].messages.at(-1).text, 'reply-late');
    assert.doesNotMatch(turns.at(-1).context, /hold/);
    await send('x'.repeat(8192));
    await send('x'.repeat(8192));
    await send('hold');
    assert.ok(Buffer.byteLength(turns.at(-1).context) <= 32768);
    assert.equal(JSON.parse(turns.at(-1).context).length, 1);
    const prior = turns.length;
    for (let i = 0; i < 2; i++) {
        const { chats } = await open()({ op: 'chat.list' });
        assert.equal(chats[0].messages.at(-1).status, 'failed');
        assert.equal(turns.length, prior);
    }
    const bad = JSON.parse(await readFile(file, 'utf8'));
    bad.chats[0].messages[0].role = 'assistant';
    await writeFile(file, JSON.stringify(bad));
    await assert.rejects(open()({ op: 'chat.list' }));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), bad);
});
