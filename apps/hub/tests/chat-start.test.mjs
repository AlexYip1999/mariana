import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../service.mjs';

// Exercise the Hub queue and real stores without launching an external engine.
async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-chat-start-')));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
    const file = path.join(home, 'chats.json');
    const readChats = async () => {
        try { return JSON.parse(await readFile(file, 'utf8')).chats; }
        catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
    };
    const starts = [];
    const dispatches = [];
    const host = {
        failStart: false, stage: 'done',
        async call({ op, definition, task }) {
            if (op === 'capabilities') return { acp: true };
            if (op === 'plan') return definition;
            if (op === 'start') {
                starts.push({ definition, chats: await readChats() });
                if (this.failStart) throw new Error('host unavailable');
            } else if (op === 'dispatch') {
                dispatches.push({ task, chats: await readChats() });
                return { tasks: [{ id: task, stage: this.stage, result: 'OK' }] };
            } else assert.equal(op, 'stop');
        },
    };
    const open = () => createService({ home, dataDir: home, host });
    return { file, open, host, starts, dispatches };
}

test('chat.start persists the first pair before dispatch and deduplicates retries across restart and deletion', async t => {
    const { open, starts, dispatches } = await workspace(t);
    const api = await open();
    const input = { op: 'chat.start', requestId: randomUUID(), text: '检查发布说明', engine: 'codex', confirm: true };
    const [first, retry] = await Promise.all([api(input), api({ ...input })]);
    assert.equal(first.chats.length, 1);
    assert.equal(first.chats[0].id, first.chatId);
    assert.equal(first.chats[0].messages[1].status, 'done');
    assert.equal(retry.replayed, true);
    assert.equal(retry.chatId, first.chatId);
    assert.deepEqual(starts[0].chats, []);
    const [{ task, chats }] = dispatches;
    assert.equal(chats.length, 1);
    assert.equal(chats[0].id, first.chatId);
    assert.deepEqual(chats[0].messages.map(m => [m.role, m.status]), [['user', 'done'], ['assistant', 'running']]);
    assert.equal(chats[0].messages[0].text, input.text);
    assert.equal(chats[0].messages[0].requestId, input.requestId);
    assert.equal(chats[0].requestId, undefined);
    assert.equal(chats[0].messages.filter(m => m.requestId === input.requestId).length, 1);
    assert.equal(chats[0].messages[1].id, task);

    const reopened = await open();
    for (const change of [{ text: '其他问题' }, { engine: 'dsh' }, { instructions: '新职责' }, { confirm: false },
        { includeContext: true }, { op: 'chat.send', id: first.chatId }]) {
        await assert.rejects(reopened({ ...input, ...change }), /已提交/);
    }
    const replay = await reopened(input);
    assert.equal(replay.replayed, true);
    assert.equal(replay.chatId, first.chatId);
    assert.deepEqual(replay.chats[0].messages, first.chats[0].messages);
    await reopened({ op: 'chat.remove', id: first.chatId });
    const afterDelete = await open();
    await assert.rejects(afterDelete(input), /已删除/);
    assert.deepEqual((await afterDelete({ op: 'chat.list' })).chats, []);
    assert.equal(starts.length, 1);
    assert.equal(dispatches.length, 1);
});

test('an interrupted first reply is marked failed on restart and never dispatched twice', async t => {
    const { open, host, dispatches } = await workspace(t);
    host.stage = 'running';
    const api = await open();
    const input = { op: 'chat.start', requestId: randomUUID(), text: '列出风险' };
    const first = await api(input);
    assert.equal(first.chats[0].messages[1].status, 'running');
    const reopened = await open();
    const recovered = await reopened({ op: 'chat.list' });
    assert.equal(recovered.chats[0].messages[1].status, 'failed');
    const replay = await reopened(input);
    assert.equal(replay.replayed, true);
    assert.equal(replay.chatId, first.chatId);
    assert.equal(replay.chats[0].messages[1].status, 'failed');
    assert.equal(dispatches.length, 1);
});

test('invalid, unconfirmed or failed starts leave no empty chat or unintended shared profile', async t => {
    const { open, host, starts, dispatches } = await workspace(t);
    const api = await open();
    const input = { op: 'chat.start', requestId: randomUUID(), engine: 'codex', text: '首条消息' };
    for (const change of [{ requestId: undefined }, { requestId: 'bad' }, { text: '  ' }, { text: '字'.repeat(2731) }]) {
        await assert.rejects(api({ ...input, confirm: true, ...change }));
    }
    await assert.rejects(api(input), /确认/);
    assert.equal(starts.length, 0);
    host.failStart = true;
    await assert.rejects(api({ ...input, confirm: true }), /启动/);
    assert.deepEqual((await api({ op: 'chat.list' })).chats, []);
    const reopened = await open();
    assert.deepEqual((await reopened({ op: 'chat.list' })).chats, []);

    const { chatId } = await reopened({ op: 'chat.create', name: '独立助理', engine: 'codex' });
    const { profiles: [source] } = await reopened({ op: 'agent.list' });
    const reuse = { op: 'chat.start', requestId: randomUUID(), agentId: source.id,
        profileRevision: source.revision, text: input.text };
    await assert.rejects(reopened(reuse), /确认/);
    await assert.rejects(reopened({ ...reuse, confirm: true }), /启动/);
    const restored = await open();
    assert.deepEqual((await restored({ op: 'chat.list' })).chats.map(c => c.id), [chatId]);
    assert.equal((await restored({ op: 'agent.list' })).profiles[0].shared, false);
    assert.equal(dispatches.length, 0);
    host.failStart = false;
    const accepted = await restored({ ...reuse, confirm: true });
    assert.equal(accepted.chats.length, 2);
    assert.equal(accepted.chats.find(c => c.id === accepted.chatId).agentId, source.id);
    assert.equal(dispatches.length, 1);
});

test('auto titles normalize and shorten the first message while manual titles never rename an independent agent', async t => {
    const { open, starts } = await workspace(t);
    const api = await open();
    const name = '校对助手';
    const instructions = '核对术语';
    const text = '检查\n  版本说明';
    const { chatId: id, chats: [chat] } = await api({ op: 'chat.start', requestId: randomUUID(), name, instructions, text });
    assert.equal(chat.title, '检查 版本说明');
    assert.equal(chat.titleSource, 'auto');
    assert.equal(chat.messages[0].text, text);
    const base = { title: chat.title, instructions };
    const title = '发布前复核';
    await api({ op: 'chat.configure', id, title, instructions, base });
    await assert.rejects(api({ op: 'chat.configure', id, title: '其他窗口', instructions, base }), /同一项/);
    const reopened = await open();
    const { chats: [edited] } = await reopened({ op: 'chat.send', id, text: '继续检查' });
    assert.equal(edited.title, title);
    assert.equal(edited.titleSource, 'manual');
    assert.equal(edited.name, name);
    assert.equal((await reopened({ op: 'agent.list' })).profiles[0].name, name);
    for (const { definition } of starts) assert.equal(definition.steps[0].members[0].label, name);

    const long = '👩‍💻'.repeat(80);
    const { chats: [short] } = await reopened({ op: 'chat.start', requestId: randomUUID(), text: long });
    assert.equal(short.titleSource, 'auto');
    assert.match(short.title, /^(?:👩‍💻)+(?:…|\.\.\.)?$/u);
    assert.ok(Buffer.byteLength(short.title) <= 256);
    assert.equal(short.messages[0].text, long);
});

test('two first messages can reuse one confirmed profile without sharing titles or transcripts', async t => {
    const { open, starts } = await workspace(t);
    const api = await open();
    const name = '项目助理';
    const { agentId, profiles: [profile] } = await api({ op: 'agent.create', name, instructions: '按期交付' });
    const input = { op: 'chat.start', requestId: randomUUID(), agentId, profileRevision: profile.revision, text: '准备提纲' };
    for (const change of [{ profileRevision: undefined }, { profileRevision: 'stale' }, { instructions: '覆盖职责' }]) {
        await assert.rejects(api({ ...input, ...change }));
    }
    const first = await api(input);
    const second = await api({ ...input, requestId: randomUUID(), text: '安排会议' });
    assert.notEqual(first.chatId, second.chatId);
    assert.equal(starts.length, 2);
    assert.equal(starts[1].definition.steps[0].members[0].context, '[]');
    await api({ op: 'chat.configure', id: first.chatId, title: '提纲定稿' });
    await api({ op: 'agent.configure', id: agentId, instructions: '新职责' });
    const reopened = await open();
    const { replayed, chats } = await reopened(input);
    assert.equal(replayed, true);
    assert.equal(starts.length, 2);
    assert.equal(chats.length, 2);
    assert.ok(chats.every(c => c.agentId === agentId && c.instructions === '新职责' && c.messages.length === 2));
    const a = chats.find(c => c.id === first.chatId);
    const b = chats.find(c => c.id === second.chatId);
    assert.deepEqual([a.title, a.titleSource, a.messages[0].text], ['提纲定稿', 'manual', input.text]);
    assert.deepEqual([b.title, b.titleSource, b.messages[0].text], ['安排会议', 'auto', '安排会议']);
    assert.equal((await reopened({ op: 'agent.list' })).profiles[0].name, name);
});

test('legacy chats retain their existing names as manual titles without rewriting the file on read', async t => {
    const { open, file } = await workspace(t);
    const legacy = { id: randomUUID(), name: '旧会话', engine: 'offline', instructions: '原职责', messages: [] };
    const original = JSON.stringify({ version: 1, chats: [legacy] });
    await writeFile(file, original);
    const api = await open();
    const { chats: [chat] } = await api({ op: 'chat.list' });
    assert.equal(chat.title ?? chat.name, legacy.name);
    assert.equal(chat.titleSource ?? 'manual', 'manual');
    assert.equal(await readFile(file, 'utf8'), original);
    const { chats: [sent] } = await api({ op: 'chat.send', id: legacy.id, text: '不要覆盖旧标题' });
    assert.equal(sent.title ?? sent.name, legacy.name);
    assert.equal(sent.instructions, legacy.instructions);
});
