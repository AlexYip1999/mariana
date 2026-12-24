import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from '../server.mjs';

test('mixed ACP and offline workflow requires confirmation and shares only opted-in role resources',
    { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
        const root = await realpath(await mkdtemp(path.join(tmpdir(), 'Mariana Hub ACP ')));
        const home = path.join(root, 'home');
        const dataDir = path.join(root, 'data');
        let hub;
        t.after(async () => {
            await hub?.close();
            await rm(root, { recursive: true, force: true, maxRetries: 3 });
        });

        for (const name of ['@agentclientprotocol/codex-acp', '@agentclientprotocol/claude-agent-acp']) {
            const dir = path.join(root, 'node_modules', name);
            await mkdir(dir, { recursive: true });
            await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }));
            await copyFile(new URL('./fixtures/role-acp.mjs', import.meta.url), path.join(dir, 'index.mjs'));
        }
        // Only the native host inherits this environment. Never resolve actual engine paths or user credentials.
        const previous = process.env;
        try {
            process.env = { SystemRoot: previous.SystemRoot, TEMP: root, TMP: root,
                MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: root };
            if (previous.MARIANA_HUB_HOST) process.env.MARIANA_HUB_HOST = previous.MARIANA_HUB_HOST;
            hub = await startHub({ port: 0, home, dataDir });
        } finally {
            process.env = previous;
        }
        const { url } = hub;
        const html = await (await fetch(url)).text();
        const token = html.match(/<meta name="hub-token" content="([a-f0-9]+)">/)?.[1];
        assert.ok(token);
        const id = 'mixed';
        async function api(op, options = {}, status = 200) {
            const response = await fetch(url + '/api', {
                method: 'POST', headers: { origin: url, 'x-hub-token': token, 'content-type': 'application/json' },
                body: JSON.stringify({ op, id, ...options }), signal: AbortSignal.timeout(8000),
            });
            const text = await response.text();
            assert.doesNotMatch(text, /PRIVATE_|SKILL\.md/);
            assert.equal(response.status, status, text);
            return JSON.parse(text).data;
        }

        const step = (role, action, decision, engine) => ({ name: role, role, action, decision, members: [
            { id: role, label: 'label-' + role, engine, instructions: 'PRIVATE_INSTRUCTIONS', context: 'PRIVATE_INPUT' },
        ] });
        const steps = [step('writer', 'draft', 'ready', 'codex'), step('relay', 'copy', 'pass', 'offline'),
            step('editor', 'review', 'approved', 'claude-code')];
        await api('save', { definition: { id, name: '测试组', steps } });
        for (const { role } of steps) {
            const dir = path.join(home, '.agents', 'skills', role);
            await mkdir(dir, { recursive: true });
            await writeFile(path.join(dir, 'SKILL.md'), 'PRIVATE_SKILL_' + role);
            const scope = id + '/' + role;
            await api('setBindings', { role: scope, skills: [role] });
            await api('saveMemory', { scope, text: 'PRIVATE_MEMORY_' + role });
        }
        await api('start', { includeContext: true }, 400);
        async function run(task) {
            let state = await api('dispatch', { task, method: '', text: 'TASK_BODY' });
            while (!state.idle) {
                await delay(25);
                state = await api('status');
            }
            return state.tasks.find(entry => entry.id === task);
        }
        for (const task of ['default', 'opted']) {
            await api('start', task === 'default' ? { confirm: true } : { confirm: true, includeContext: true });
            const result = await run(task);
            assert.equal(result.stage, 'done', JSON.stringify(result.history));
            assert.deepEqual(result.history.map(entry => entry.target), ['writer', 'relay', 'editor']);
            assert.equal(result.result, 'reviewed');
            if (task === 'opted') assert.equal((await run('failure')).stage, 'failed');
            await api('stop');
        }

        const { projectId, groupId } = await api('project.create', { name: '异构项目' });
        const memberIds = [];
        for (const { role, members } of steps) {
            const { memberId } = await api('project.add', {
                projectId, groupId, name: role, engine: members[0].engine, instructions: 'INSTRUCTIONS_' + role,
            });
            memberIds.push(memberId);
        }
        const { taskId } = await api('project.propose', {
            projectId, groupId, memberIds, goals: steps.map(s => 'GOAL_' + s.role), text: 'TASK_BODY',
        });
        await api('project.approve', { projectId, taskId }, 400);
        let result = await api('project.approve', { projectId, taskId, confirm: true });
        while (result.projects[0].tasks[0].stage === 'running') {
            await delay(50);
            result = await api('project.list');
        }
        const task = result.projects[0].tasks[0];
        assert.equal(task.stage, 'done', JSON.stringify(task.history));
        assert.equal(task.result, 'reviewed');
        assert.deepEqual(task.history.map(entry => entry.target), memberIds);

        const auto = await api('project.create', { name: '自动拆单', assistant: { name: 'planner', engine: 'codex' } });
        const scope = { projectId: auto.projectId, groupId: auto.groupId };
        const added = await api('project.add', { ...scope, name: 'editor', engine: 'claude-code', instructions: 'WORKER_ONLY', skills: ['校对'] });
        const { leadId: plannerId, plannerRevision } = added.projects[0].groups[0];
        await api('project.auto', { ...scope, requestId: crypto.randomUUID(), plannerRevision, text: 'no consent' }, 400);
        const consent = { confirmPlanner: true, plannerId, plannerRevision };
        async function latest() {
            const timeout = Date.now() + 7000;
            do {
                const state = (await api('project.list')).projects[0].tasks[0];
                if (state.stage !== 'running' && state.stage !== 'planning') return state;
                await delay(30);
            } while (Date.now() < timeout);
            assert.fail('automatic workflow timed out');
        }
        for (const text of ['BAD_PLAN', 'REJECT_PLAN', 'PROOFREAD', 'REFUSE', 'HOLD']) {
            await api('project.auto', { ...scope, ...consent, requestId: crypto.randomUUID(), text });
            const proposal = await latest();
            if (text === 'BAD_PLAN') {
                assert.equal(proposal.stage, 'failed');
                assert.equal(proposal.steps.length, 0);
                continue;
            }
            if (text === 'REJECT_PLAN') {
                assert.equal(proposal.stage, 'rejected');
                assert.equal(proposal.steps.length, 0);
                assert.match(proposal.error, /无法为该任务拟定方案/);
                continue;
            }
            assert.equal(proposal.stage, 'pending', proposal.error);
            assert.deepEqual(proposal.history, []);
            const approval = { ...scope, taskId: proposal.id, revision: proposal.revision };
            await api('project.approve', approval, 400);
            await api('project.approve', { ...approval, confirm: true });
            if (text === 'HOLD') await api('project.cancel', approval);
            const report = await latest();
            if (text === 'HOLD') assert.equal(report.stage, 'withdrawn');
            else if (text === 'REFUSE') {
                assert.equal(report.stage, 'rejected');
                assert.equal(report.steps[1].status, 'cancelled');
                const retry = { ...approval, ...consent, feedback: '重新检查交付要求' };
                await api('project.revise', retry);
                const revised = await latest();
                assert.equal(revised.stage, 'pending', revised.error);
                assert.equal(revised.parentId, report.id);
                await api('project.revise', retry, 400);
            } else {
                assert.equal(report.stage, 'review', report.error);
                assert.deepEqual(report.steps.map(s => s.result), ['checked D1', 'checked D2']);
            }
        }
    });
