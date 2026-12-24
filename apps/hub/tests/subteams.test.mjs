import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../service.mjs';
import { createProgress, restoreProgress } from '../progress.mjs';

const confirm = { confirm: true, confirmDelegation: true };
const taskOf = state => state.projects[0].tasks[0];
const replyOf = state => state.chats[0].messages.at(-1);

test('progress separates concurrent sessions and repeated seats, and freezes a cancelled command', () => {
    let emit;
    const progress = createProgress({ onProgress(fn) { emit = fn; } }, { progress: true });
    const step = id => ({ id, status: 'running', memberId: 'shared', delegation: { members: [
        { agentId: 'A', depth: 1 }, { agentId: 'B', depth: 2 }, { agentId: 'C', depth: 1 },
    ] } });
    const rows = [step('D1'), step('D2')];
    progress.begin('one', 'task-1', rows);
    progress.begin('two', 'task-2', [step('D1')]);
    const updates = [];
    const stop = progress.subscribe(frame => updates.push(frame));
    const [first, second, third] = updates.map(f => f.progressId);
    assert.equal(new Set([first, second, third]).size, 3);
    updates.length = 0;
    const send = (id, command, event, target = 'shared') => emit({ id, command, target, event });
    const assigned = { kind: 'assigned', agentId: 'A', attempt: 1, after: [], goal: '核对', report: 'PRIVATE', ordinal: 99 };
    send('one', 'D1', assigned, 'wrong');
    send('one', 'D1', { ...assigned, agentId: 'unknown' });
    send('one', 'D1', { ...assigned, after: ['B'] });
    send('one', 'D1', { ...assigned, kind: 'unexpected' });
    send('one', 'D1', { ...assigned, goal: 'x'.repeat(513) });
    assert.equal(updates.length, 0);
    send('one', 'D1', assigned);
    send('two', 'D1', assigned);
    send('one', 'D2', assigned);
    assert.deepEqual(updates.map(f => f.progressId), [first, third, second]);
    assert.deepEqual(updates.map(f => f.progress.at(-1).ordinal), [1, 1, 2]);
    assert.doesNotMatch(JSON.stringify(updates), /PRIVATE/);
    rows[0].status = 'cancelled';
    progress.capture('one', rows);
    send('one', 'D1', { kind: 'reported', agentId: 'A' });
    send('one', 'D2', { kind: 'started', agentId: 'A' });
    assert.deepEqual(rows[0].progress.map(e => e.kind), ['assigned', 'cancelled']);
    assert.deepEqual(updates.map(f => f.progress.at(-1).ordinal), [1, 1, 2, 3, 4]);
    const legacy = structuredClone(rows[0]);
    for (const e of legacy.progress) delete e.ordinal;
    restoreProgress(legacy);
    assert.deepEqual(legacy.progress.map(e => e.kind), ['assigned', 'cancelled']);
    assert.equal(progress.view('one', rows)[0].progressId, undefined);
    assert.deepEqual(progress.view('one', rows)[1].progress.map(e => e.kind), ['assigned', 'started']);
    const resumed = [];
    const disconnect = progress.subscribe(frame => resumed.push(frame), true);
    disconnect();
    assert.deepEqual(resumed.map(f => f.progressId), [first, second, third]);
    assert.deepEqual(resumed[0].progress, rows[0].progress);
    progress.end('one');
    send('one', 'D2', assigned);
    assert.equal(updates.length, 5);
    stop();
    send('two', 'D1', assigned);
    assert.equal(updates.length, 5);
    const restored = structuredClone(rows[0]);
    restored.progress[0].seq = 50;
    restoreProgress(restored);
    assert.equal(restored.progress, undefined);
    assert.equal(restored.status, 'cancelled');
});

async function workspace(t) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-subteams-')));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
    const dataDir = path.join(home, 'hub');
    const calls = [];
    const last = op => calls.findLast(r => r.op === op);
    const member = () => last('start').definition.steps[0].members[0];
    const result = { text: 'OK' };
    const open = (capabilities = { acp: true, nativeTeam: true, subteams: true, autonomous: true }) => createService({
        home, dataDir, host: { async call(request) {
            calls.push(structuredClone(request));
            const { op, definition, task, steps } = request;
            if (op === 'capabilities') return capabilities;
            if (op === 'plan') return definition;
            const record = { status: 'succeeded', delegated: result.ids, coordination: result.trace };
            if (op === 'dispatch' || op === 'status') {
                const history = [{ ...record, id: task + '/1', target: member().id }];
                const stage = result.wait ? 'running' : 'done';
                return { tasks: [{ id: task, stage, step: 0, history, result: result.text }] };
            }
            if (op === 'batch.start') return {
                stage: 'done', events: steps.map(({ id }) => ({ id, status: 'succeeded' })),
                steps: steps.map(s => ({ id: s.id, result: result.text, ...record })),
            };
            assert.ok(['start', 'stop', 'batch.stop'].includes(op), op);
        } },
    });
    const api = await open();
    const add = async (name, fields = {}) => (await api({
        op: 'agent.create', engine: 'codex', name, instructions: 'private-' + name, ...fields,
    })).agentId;
    const leaf = await add('leaf', { model: 'provider/flash', engine: 'dsh' });
    const middle = await add('middle', { model: 'flash[1m]', engine: 'claude-code', subteam: [leaf] });
    const peer = await add('peer');
    const lead = await add('lead', { model: 'reasoner[low]', subteam: [middle, peer] });
    result.ids = [leaf, middle, peer];
    const saved = key => readFile(path.join(dataDir, key + '.json'), 'utf8');
    const current = async id => (await api({ op: 'agent.list' })).profiles.find(a => a.id === id);
    async function resources() {
        for (const [id, key] of [[lead, 'lead'], [middle, 'middle'], [leaf, 'leaf'], [peer, 'peer']]) {
            const folder = path.join(home, '.agents', 'skills', key);
            await mkdir(folder, { recursive: true });
            await writeFile(path.join(folder, 'SKILL.md'), 'SKILL_' + key);
            await api({ op: 'setBindings', role: id, skills: [key] });
            await api({ op: 'saveMemory', scope: id, text: 'MEMORY_' + key });
        }
        return { includeContext: true, contextRevision: (await api({ op: 'index' })).contextRevision };
    }
    async function project() {
        const { projectId, groupId } = await api({ op: 'project.create', name: 'Project', assistant: { name: 'Planner' } });
        const { memberId } = await api({ op: 'project.add', projectId, groupId, agentId: lead });
        return async auto => {
            const input = { projectId, groupId, text: 'lead' };
            const proposal = taskOf(await api(auto ? { ...input, op: 'project.auto', requestId: crypto.randomUUID() } :
                { ...input, op: 'project.propose', memberIds: [memberId], goals: ['check'] }));
            assert.equal(proposal.stage, 'pending');
            assert.equal(proposal.steps[0].profileId, lead);
            assert.equal(proposal.steps[0].delegation.members.length, 3);
            return { op: 'project.approve', projectId, taskId: proposal.id, revision: proposal.revision };
        };
    }
    return { api, open, add, current, saved, lead, middle, leaf, peer, result, member, calls, last, resources, project };
}

function isolated(root) {
    const [mid, peer] = root.subteam;
    const leaf = mid.subteam[0];
    assert.deepEqual([root.model, mid.model, leaf.model, peer.model], ['reasoner[low]', 'flash[1m]', 'provider/flash', undefined]);
    for (const [entry, name] of [[root, 'lead'], [mid, 'middle'], [leaf, 'leaf'], [peer, 'peer']]) {
        assert.ok(entry.instructions.includes('private-' + name));
        assert.deepEqual(entry.context.match(/(?:SKILL|MEMORY)_\w+/g).sort(), ['MEMORY_' + name, 'SKILL_' + name]);
    }
}

test('shared subteams validate every affected ancestor atomically and keep references across restart', async t => {
    const { api, open, add, current, saved, leaf, middle, peer, lead } = await workspace(t);
    const other = await add('other', { subteam: [leaf] });
    assert.deepEqual((await current(leaf)).parents.map(p => p.id), [middle, other]);
    const offline = await add('demo', { engine: 'offline' });
    const original = await saved('agents');
    const edit = (id, fields) => api({ op: 'agent.configure', id, ...fields });
    for (const [id, change] of [
        [leaf, { subteam: [lead] }], [leaf, { subteam: [peer] }], [middle, { subteam: [peer] }],
        [lead, { subteam: [middle, middle] }], [lead, { subteam: ['unknown'] }], [lead, { subteam: [offline] }],
        [lead, { subteam: [leaf, middle, peer, offline, other] }], [leaf, { nativeTeam: true }],
        [lead, { nativeTeam: true }], [offline, { model: 'flash' }], [peer, { model: '--other-flag' }],
        [peer, { model: 'first\nsecond' }], [peer, { model: 'x'.repeat(129) }], [peer, { model: 3 }],
    ]) await assert.rejects(edit(id, change));
    await assert.rejects(api({ op: 'agent.remove', id: leaf }), /上级/);
    assert.equal(await saved('agents'), original);
    const before = await current(lead);
    await edit(leaf, { instructions: 'new-role', model: 'updated/flash' });
    const after = await current(lead);
    assert.notEqual(before.revision, after.revision);
    await assert.rejects(edit(lead, { revision: before.revision, subteam: [] }), /配置已更新/);
    const run = await open();
    assert.deepEqual((await run({ op: 'agent.list' })).profiles.find(a => a.id === lead), after);
    await edit(lead, { subteam: [], model: '' });
    assert.equal((await current(lead)).subteam, undefined);
    assert.equal((await current(lead)).model, undefined);
});

test('chat pins a three-level team, isolates private data, and checks host completions in postorder', async t => {
    const { api, open, lead, leaf, resources, saved, result, member, calls } = await workspace(t);
    const { chatId: id, chats } = await api({ op: 'chat.create', agentId: lead });
    const { agentRevision, delegation } = chats[0];
    assert.deepEqual(delegation.members.map(m => m.depth), [1, 2, 1]);
    const send = { op: 'chat.send', id, text: 'private chat', agentRevision, ...confirm };
    const context = await resources();
    const before = calls.length;
    for (const change of [{ confirm: false }, { confirmDelegation: false }, { agentRevision: undefined },
        { includeContext: true }, { includeContext: true, contextRevision: 'stale' }]) {
        await assert.rejects(api({ ...send, ...change }));
    }
    assert.equal(calls.length, before);
    const old = await open({ acp: true });
    await assert.rejects(old(send), /宿主/);
    const first = replyOf(await api({ ...send, ...context }));
    assert.deepEqual(first.delegated, result.ids);
    isolated(member());
    const second = replyOf(await api({ ...send, text: 'follow up' }));
    assert.equal(second.status, 'done');
    assert.match(member().context, /private chat/);
    assert.doesNotMatch(JSON.stringify(member().subteam), /private chat|MEMORY_|SKILL_/);
    assert.doesNotMatch(await saved('chats'), /private-leaf|MEMORY_|SKILL_/);
    const ids = result.ids;
    result.text = JSON.stringify({ delegated: ids });
    for (const invalid of [undefined, [leaf], ids.toReversed(), [leaf, leaf, ids[2]]]) {
        result.ids = invalid;
        const msg = replyOf(await api(send));
        assert.equal(msg.status, 'failed');
        assert.equal(msg.delegated, undefined);
        assert.doesNotMatch(msg.text, /delegated/);
    }
    result.ids = ids;
    result.wait = true;
    result.text = 'ok';
    await api(send);
    await api({ op: 'agent.configure', id: leaf, model: 'next' });
    result.wait = false;
    const completed = replyOf(await api({ op: 'chat.list' }));
    assert.equal(completed.delegation.members[1].model, 'provider/flash');
    assert.deepEqual(completed.delegated, ids);
    await assert.rejects(api(send), /配置已变化/);
    assert.deepEqual(replyOf(await (await open())({ op: 'chat.list' })), completed);
});

for (const auto of [false, true]) {
    test((auto ? 'automatic' : 'manual') + ' dispatch rejects stale descendant changes and incomplete execution', async t => {
        const { api, open, leaf, project, result, resources, saved, last, calls, member } = await workspace(t);
        const propose = await project();
        const old = await propose(auto);
        const context = await resources();
        const before = calls.length;
        await assert.rejects(api({ ...old, confirm: true }), /确认/);
        await api({ op: 'agent.configure', id: leaf, instructions: 'private-leaf updated' });
        await assert.rejects(api({ ...old, ...confirm }), /方案/);
        assert.equal(calls.length, before);
        const approval = await propose(auto);
        const task = taskOf(await api({ ...approval, ...confirm, ...context }));
        assert.equal(task.stage, auto ? 'review' : 'done');
        assert.deepEqual(task.steps[0].delegated, result.ids);
        const root = auto ? last('batch.start').steps[0] : member();
        if (!auto) assert.equal(root.goal, 'check');
        isolated(root);
        assert.doesNotMatch(await saved('projects'), /private-leaf|MEMORY_|SKILL_/);
        result.text = 'FORGED';
        result.ids = [leaf];
        const failed = taskOf(await api({ ...await propose(auto), ...confirm }));
        assert.equal(failed.stage, 'failed');
        assert.notEqual(failed.steps[0].status, 'succeeded');
        const records = (await (await open())({ op: 'project.list' })).projects[0].tasks;
        assert.doesNotMatch(JSON.stringify(records), /FORGED/);
        assert.deepEqual(records[1].steps[0].delegated, task.steps[0].delegated);
    });
}

test('the planner uses its approved model without invoking its children and legacy workflow imports cannot delegate', async t => {
    const { api, lead, member, result } = await workspace(t);
    result.wait = true;
    const { projectId, groupId, projects } = await api({ op: 'project.create', name: 'Review', assistant: { agentId: lead } });
    const plan = { op: 'project.auto', projectId, groupId, text: 'review', confirmPlanner: true,
        requestId: crypto.randomUUID(), plannerId: projects[0].groups[0].leadId, plannerRevision: projects[0].groups[0].plannerRevision };
    await assert.rejects(api({ ...plan, plannerModel: 'different' }), /模型/);
    await api({ ...plan, plannerModel: 'reasoner[low]' });
    assert.equal(member().model, 'reasoner[low]');
    assert.equal(member().subteam, undefined);
    assert.doesNotMatch(member().instructions, /private-leaf|private-peer/);
    const definition = structuredClone((await api({ op: 'index' })).teams[0]);
    definition.id = 'custom';
    definition.steps[0].members[0].subteam = [{ agentId: lead }];
    await assert.rejects(api({ op: 'save', definition }), /顺序流程/);
});

const job = (agentId, after = [], attempts = 1, feedback) => ({
    agentId, after, attempts, goal: '完成核对', ...(feedback && { feedback }),
});
const decision = (jobs, owner = '') => ({ owner, jobs });
const authorize = { ...confirm, confirmAutonomous: true };

test('autonomous dispatch requires explicit consent, a fresh capability roster and an eligible supervisor', async t => {
    const { api, open, leaf, middle, current, lead, project, calls } = await workspace(t);
    const configure = (id, fields) => api({ op: 'agent.configure', id, ...fields });
    await assert.rejects(configure(leaf, { autonomous: true }), /直属/);
    await assert.rejects(configure(lead, { autonomous: 'yes' }));
    const propose = await project();
    const fixed = await propose(false);
    await configure(lead, { autonomous: true });
    await assert.rejects(api({ ...fixed, ...authorize }), /方案/);
    await configure(middle, { skills: ['核对'], autonomous: true });
    const { chatId: id, chats } = await api({ op: 'chat.create', agentId: lead });
    assert.equal(chats[0].delegation.autonomous, true);
    assert.deepEqual(chats[0].delegation.members[0].skills, ['核对']);
    assert.equal(chats[0].delegation.members[0].autonomous, true);
    const send = { op: 'chat.send', text: '核对', id, agentRevision: chats[0].agentRevision };
    const approvals = [await propose(false), await propose(true)];
    const previous = await open({ acp: true, subteams: true });
    const before = calls.length;
    for (const op of [send, ...approvals]) {
        await assert.rejects(api({ ...op, ...confirm }), /自主派工/);
        await assert.rejects(api({ ...op, ...authorize, confirmDelegation: false }), /子团队/);
        await assert.rejects(previous({ ...op, ...authorize }), /宿主/);
    }
    await configure(leaf, { skills: ['新能力'] });
    assert.notEqual((await current(lead)).revision, send.agentRevision);
    await assert.rejects(api({ ...send, ...authorize }), /配置/);
    for (const op of approvals) await assert.rejects(api({ ...op, ...authorize }), /方案/);
    assert.equal(calls.length, before);
});

test('nested decisions attest only the selected subtree and survive configuration changes', async t => {
    const { api, open, lead, middle, peer, leaf, result, saved, member } = await workspace(t);
    for (const id of [lead, middle]) await api({ op: 'agent.configure', id, autonomous: true, skills: ['核对'] });
    const { chatId: id, chats } = await api({ op: 'chat.create', agentId: lead });
    const send = { op: 'chat.send', id, agentRevision: chats[0].agentRevision, text: '核对', ...authorize };
    result.ids = [];
    result.trace = { decisions: [decision([])] };
    const self = replyOf(await api(send));
    assert.deepEqual(self.delegated, []);
    assert.equal(self.status, 'done');
    assert.equal(member().autonomous, true);
    assert.equal(member().subteam[0].autonomous, true);
    assert.deepEqual(member().subteam[0].skills, ['核对']);
    result.ids = [leaf, middle];
    result.trace = { decisions: [decision([job(middle)]), decision([job(leaf)], middle)] };
    const ok = replyOf(await api(send));
    assert.equal(ok.status, 'done');
    assert.deepEqual(ok.delegated, [leaf, middle]);
    assert.deepEqual(ok.coordination, result.trace);
    result.text = 'FORGED_TRACE';
    for (const decisions of [
        undefined, [], [decision([])], [decision([job(middle)])], [decision([]), decision([])],
        [decision([job(leaf)]), decision([job(middle)], middle)],
        [decision([job(middle)]), decision([job(peer)], middle)],
        [decision([job(middle, [peer])]), decision([job(leaf)], middle)],
        [decision([job(middle)]), decision([job(leaf), job(leaf)], middle)],
        [decision([job(middle)]), decision([job(leaf)], middle), decision([], peer)],
    ]) {
        result.trace = decisions ? { decisions } : undefined;
        const invalid = replyOf(await api(send));
        assert.equal(invalid.status, 'failed');
        assert.equal(invalid.coordination, undefined);
    }
    assert.doesNotMatch(await saved('chats'), /FORGED_TRACE/);
    await api({ op: 'agent.configure', id: lead, autonomous: false, subteam: [peer] });
    const restored = (await (await open())({ op: 'chat.list' })).chats[0].messages;
    assert.deepEqual(restored[3], ok);
});

for (const auto of [false, true]) {
    test((auto ? 'automatic' : 'manual') + ' accepts a single targeted revision and requires all dependent reports again', async t => {
        const { api, open, lead, middle, peer, leaf, result, project } = await workspace(t);
        await api({ op: 'agent.configure', id: lead, autonomous: true });
        const propose = await project();
        const approval = await propose(auto);
        const correction = job(peer, [], 2, '修正错字');
        const dependent = job(middle, [peer], 2);
        result.ids = [leaf, middle, peer];
        result.trace = { decisions: [decision([correction, dependent])] };
        const completed = taskOf(await api({ ...approval, ...authorize }));
        assert.equal(completed.stage, auto ? 'review' : 'done');
        assert.deepEqual(completed.steps[0].coordination, result.trace);
        for (const jobs of [
            [correction, job(middle, [peer])], [correction, job(middle, [], 2)],
            [correction, job(middle, [peer], 2, 'again')], [job(peer, [], 2), dependent],
            [correction, { ...dependent, report: 'forged' }], [correction, job(middle, [middle])],
        ]) {
            result.trace = { decisions: [decision(jobs)] };
            assert.equal(taskOf(await api({ ...await propose(auto), ...authorize })).stage, 'failed');
        }
        const records = (await (await open())({ op: 'project.list' })).projects[0].tasks;
        assert.deepEqual(records.at(-1).steps[0].coordination, completed.steps[0].coordination);
    });
}
