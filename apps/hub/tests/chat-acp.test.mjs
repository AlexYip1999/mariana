import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openHost } from '../native.mjs';
import { createService } from '../service.mjs';

async function isolatedService(t, fixture) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'Mariana Chat ACP ')));
    const name = '@agentclientprotocol/codex-acp';
    const adapter = path.join(root, 'node_modules', name);
    let host;
    t.after(async () => {
        host?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    await mkdir(adapter, { recursive: true });
    await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }));
    await copyFile(new URL('./fixtures/' + fixture, import.meta.url), path.join(adapter, 'index.mjs'));
    const env = process.env;
    try {
        process.env = { SystemRoot: env.SystemRoot, TMP: root, TEMP: root,
            MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: root };
        host = openHost(env.MARIANA_HUB_HOST || path.resolve(import.meta.dirname,
            '../../../build/vs2022/bin/Debug/agent-hub-host.exe'));
    } finally { process.env = env; }
    return { api: await createService({ home: root, dataDir: path.join(root, 'data'), host }), adapter };
}

test('native ACP chat requires fresh consent, scopes context, handles cancellation and suppresses bridge diagnostics',
    { skip: process.platform !== 'win32', timeout: 25000 }, async t => {
        const { api } = await isolatedService(t, 'chat-acp.mjs');
        const create = { op: 'chat.create', engine: 'codex', name: '对话' };
        await api({ ...create, instructions: 'DO_NOT_SHARE' });
        const { chatId: id } = await api({ ...create, instructions: '自定义职责' });
        const submit = { op: 'chat.send', id };
        async function ask(text) {
            await assert.rejects(api({ ...submit, text }), /确认/);
            let state = await api({ ...submit, text, confirm: true });
            for (let i = 0; i < 250; i++) {
                const reply = state.chats.find(c => c.id === id).messages.at(-1);
                if (reply.status !== 'running') return reply;
                await delay(30);
                state = await api({ op: 'chat.list' });
            }
            assert.fail('Chat did not settle');
        }
        const first = await ask('第一条');
        assert.equal(first.status, 'done', first.text);
        assert.deepEqual(JSON.parse(first.text), { history: [], echo: '第一条' });
        await api({ ...submit, text: '等待取消', confirm: true });
        assert.equal((await api({ op: 'chat.cancel', id })).chats[0].messages.at(-1).status, 'cancelled');
        const failed = await ask('失败');
        assert.equal(failed.status, 'failed');
        assert.doesNotMatch(failed.text, /PRIVATE/);
        const blocked = await ask('协议');
        assert.equal(blocked.status, 'failed');
        assert.match(blocked.text, /CodeMaker Hub.*通知中心/);
        assert.doesNotMatch(blocked.text, /PRIVATE/);
        const next = await ask('第二条');
        assert.equal(next.status, 'done', next.text);
        assert.deepEqual(JSON.parse(next.text), {
            history: [{ user: '第一条', assistant: first.text }], echo: '第二条',
        });
    });

test('configured ACP hierarchy selects a model per node and only shares direct reports before handoff',
    { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
        const { api } = await isolatedService(t, 'subteam-acp.mjs');
        async function agent(name, subteam) {
            const { agentId } = await api({ op: 'agent.create', engine: 'codex', model: name,
                name, instructions: 'ROLE_' + name, subteam });
            await api({ op: 'saveMemory', scope: agentId, text: 'PRIVATE_' + name });
            return agentId;
        }
        const leaf = await agent('leaf');
        const branch = await agent('branch', [leaf]);
        const peer = await agent('peer');
        const root = await agent('Alpha', [branch, peer]);
        const final = await agent('Bravo');
        const { projectId, groupId } = await api({ op: 'project.create', name: 'Nested', assistant: { name: 'Planner' } });
        const memberIds = [];
        for (const agentId of [root, final]) {
            memberIds.push((await api({ op: 'project.add', groupId, projectId, agentId })).memberId);
        }
        for (const auto of [true, false]) {
            const options = { groupId, projectId, text: 'Alpha prepares then Bravo accepts' };
            const state = await api(auto ? { op: 'project.auto', requestId: crypto.randomUUID(), ...options } : {
                op: 'project.propose', ...options, memberIds, goals: ['prepare', 'accept'],
            });
            const plan = state.projects[0].tasks[0];
            assert.deepEqual(plan.steps.map(step => step.memberId), memberIds);
            let result = await api({ op: 'project.approve', projectId, taskId: plan.id, revision: plan.revision,
                confirm: true, confirmDelegation: true, includeContext: true,
                contextRevision: (await api({ op: 'index' })).contextRevision });
            while (result.projects[0].tasks[0].stage === 'running') {
                await delay(30);
                result = await api({ op: 'project.list' });
            }
            const task = result.projects[0].tasks[0];
            assert.equal(task.stage, auto ? 'review' : 'done', JSON.stringify(task));
            assert.deepEqual(task.steps[0].delegated, [leaf, branch, peer]);
            assert.match(task.result, /accepted$/);
            assert.doesNotMatch(JSON.stringify(task), /PRIVATE_|ROLE_|REPORT_/);
        }
    });

test('autonomous ACP dispatch overlaps producers, revises only affected work and hands off accepted evidence',
    { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
        const { api, adapter } = await isolatedService(t, 'dispatch-acp.mjs');
        const frames = [];
        const unsubscribe = api.subscribeProgress(frame => frames.push(frame));
        t.after(unsubscribe);
        function replay() {
            const latest = [];
            const stop = api.subscribeProgress(frame => latest.push(frame));
            stop();
            return latest;
        }
        async function agent(name, options = {}) {
            const { agentId } = await api({ op: 'agent.create', engine: 'codex', model: 'model_' + name,
                name, instructions: 'ROLE_' + name, ...options });
            await api({ op: 'saveMemory', scope: agentId, text: 'PRIVATE_' + name });
            return agentId;
        }
        const writer = await agent('Writer', { skills: ['copy'] });
        const artist = await agent('Artist', { skills: ['art'] });
        const editor = await agent('Editor', { skills: ['synthesis'] });
        const auditor = await agent('Auditor', { skills: ['audit'] });
        const lead = await agent('Alpha', { autonomous: true, subteam: [writer, artist, editor, auditor] });
        const final = await agent('Bravo');
        const { projectId, groupId } = await api({ op: 'project.create', name: 'Dispatch', assistant: { name: 'Planner' } });
        const memberIds = [];
        for (const agentId of [lead, final]) {
            memberIds.push((await api({ op: 'project.add', groupId, projectId, agentId })).memberId);
        }
        const plan = (await api({ op: 'project.auto', requestId: crypto.randomUUID(), projectId, groupId,
            text: 'Alpha prepares illustrated copy then Bravo accepts' })).projects[0].tasks[0];
        assert.deepEqual(plan.steps.map(s => s.memberId), memberIds);
        const consent = { confirm: true, confirmDelegation: true, confirmAutonomous: true };
        const gate = path.join(adapter, 'await-progress');
        await writeFile(gate, '');
        let result = await api({ op: 'project.approve', projectId, taskId: plan.id, revision: plan.revision,
            ...consent, includeContext: true, contextRevision: (await api({ op: 'index' })).contextRevision });
        const running = result.projects[0].tasks[0].steps[0];
        assert.equal(running.status, 'running');
        assert.ok(running.progressId);
        // Both adapters are held until we receive live frames, with no tick
        // or project.list call that could have caused a status refresh.
        for (let i = 0; i < 250 && frames.at(-1)?.progress.filter(e => e.kind === 'started').length !== 2; i++) {
            await delay(20);
        }
        const live = frames.at(-1);
        assert.equal(live?.progressId, running.progressId);
        assert.deepEqual(new Set(live.progress.filter(e => e.kind === 'started').map(e => e.agentId)), new Set([writer, artist]));
        assert.ok(!live.progress.some(e => e.kind === 'reported'));
        const downstream = result.projects[0].tasks[0].steps[1];
        assert.ok(downstream.progressId);
        assert.deepEqual(replay(), [live, { progressId: downstream.progressId, progress: [] }]);
        await rm(gate);
        while (result.projects[0].tasks[0].stage === 'running') {
            await delay(30);
            result = await api({ op: 'project.list' });
        }
        const task = result.projects[0].tasks[0];
        assert.equal(task.stage, 'review', JSON.stringify(task));
        const { progress, progressId } = task.steps[0];
        assert.equal(progressId, undefined);
        assert.deepEqual(replay(), []);
        const upstream = frames.filter(f => f.progressId === running.progressId);
        assert.deepEqual(upstream.at(-1).progress, progress);
        for (const frame of upstream) {
            assert.deepEqual(frame.progress, progress.slice(0, frame.progress.length));
        }
        const next = frames.filter(f => f.progressId === downstream.progressId);
        assert.equal(frames.length, upstream.length + next.length);
        assert.deepEqual(next.map(f => f.progress.at(-1).kind), ['started', 'reported']);
        assert.deepEqual(next.at(-1).progress, task.steps[1].progress);
        assert.ok(frames.indexOf(upstream.at(-1)) < frames.indexOf(next[0]));
        assert.doesNotMatch(JSON.stringify(frames), /PRIVATE_|ROLE_|REPORT_|final delivery/);
        for (const [index, event] of progress.entries()) {
            assert.equal(event.seq, index + 1);
            assert.ok(Number.isFinite(Date.parse(event.at)));
        }
        const kinds = id => progress.filter(e => e.agentId === id).map(e => e.kind);
        assert.deepEqual(kinds(''), ['planning', 'reviewing', 'reviewing', 'accepted', 'synthesizing']);
        const cycle = ['assigned', 'started', 'reported'];
        assert.deepEqual(kinds(writer), [...cycle, 'returned', ...cycle]);
        assert.deepEqual(kinds(artist), cycle);
        assert.deepEqual(kinds(editor), [...cycle, ...cycle]);
        assert.deepEqual(kinds(auditor), []);
        const revision = progress.find(e => e.kind === 'returned');
        assert.equal(revision.feedback, 'correct the title');
        const restarts = progress.filter(e => e.kind === 'started' && e.attempt === 2);
        assert.deepEqual(restarts.map(e => e.agentId), [writer, editor]);
        assert.ok(restarts[0].seq > revision.seq);
        assert.deepEqual(progress.find(e => e.kind === 'assigned' && e.agentId === editor).after, [writer, artist]);
        assert.deepEqual(task.steps[0].delegated, [writer, artist, editor]);
        assert.deepEqual(task.steps[0].coordination, { decisions: [{ owner: '', jobs: [
            { agentId: writer, goal: 'write copy', after: [], attempts: 2, feedback: 'correct the title' },
            { agentId: artist, goal: 'make art', after: [], attempts: 1 },
            { agentId: editor, goal: 'combine both', after: [writer, artist], attempts: 2 },
        ] }] });
        assert.match(task.result, /accepted$/);
        assert.doesNotMatch(JSON.stringify(task), /PRIVATE_|ROLE_|REPORT_/);

        frames.length = 0;
        const { chatId: id, chats } = await api({ op: 'chat.create', agentId: lead });
        let chat = await api({ op: 'chat.send', id, text: 'outside roster', ...consent, agentRevision: chats[0].agentRevision });
        while (chat.chats[0].messages.at(-1).status === 'running') {
            await delay(30);
            chat = await api({ op: 'chat.list' });
        }
        const reply = chat.chats[0].messages.at(-1);
        assert.equal(reply.status, 'failed');
        assert.match(reply.text, /派工方案无效/);
        assert.equal(reply.coordination, undefined);
        assert.equal(reply.progressId, undefined);
        assert.deepEqual(reply.progress.map(e => e.kind), ['planning', 'failed']);
        assert.deepEqual(frames.at(-1).progress, reply.progress);
        assert.notEqual(frames.at(-1).progressId, running.progressId);
        assert.deepEqual(replay(), []);
    });
