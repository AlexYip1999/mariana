import { createHash, randomUUID } from 'node:crypto';
import { childrenOf, confirmNative, engineError, RequestError } from './native.mjs';
import { checkRecord, confirmDelegation, executionMode, expandTeams, verifiedDelegates } from './subteams.mjs';
import { createDispatch, restoreAutomatic, staleProposal } from './dispatch.mjs';
import { plannerRevision } from './planner.mjs';
import { validProfileId } from './profiles.mjs';
import { attachMemberContext, memberIdentity } from './resources.mjs';
import { jsonFile, projectBytes } from './storage.mjs';
import { restoreProgress } from './progress.mjs';
import { createArtifactStore } from './artifacts.mjs';
import { readDelivery } from './delivery.mjs';
import { available, canLearn, changeWorkflow, saveWorkflow } from './workflows.mjs';
import { createRoleSessions } from './role-sessions.mjs';
import {
    archive, beginDecision, beginSubmission, closed, leaveGroup, readArchive, validateArchives, verifySubmissions, verifyVersions,
} from './project-history.mjs';

const engines = ['offline', 'codex', 'claude-code', 'dsh'];
const terminal = ['done', 'withdrawn', 'failed', 'rejected'];
const limits = { projects: 32, groups: 64, members: 128, steps: 8 };
const active = task => task.stage === 'running' || task.stage === 'planning';
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const saveError = '交付尚未保存，正在重试写入。列表显示上次保存的状态，请勿重复派工。';

// Budget the entire final record, counting only the outstanding part on
// subsequent writes. Optional progress must never consume another run's space.
function outstanding(task) {
    if (!active(task)) return 0;
    // Planning can return eight full seats including their delegation trees.
    if (task.stage === 'planning') return 1024 * 1024;
    // Worst-case JSON escapes use six bytes. A batch may store every result
    // twice (step and final delivery). Include labels, receipts and audit rows.
    const batch = task.mode === 'auto';
    let bound = 128 * 1024 + 6 * (batch ? 2 * task.steps.length * 8192 : 65536);
    for (const step of task.steps) {
        if (step.delegation) bound += 160 * 1024;
    }
    // Only receipts already written can offset the budget. Long goals,
    // roster snapshots and progress occupy additional space throughout.
    const steps = task.steps.map(({ result, delegated, coordination, children, status, error }) =>
        ({ result, delegated, coordination, children, status, error }));
    return Math.max(0, bound - bytes({ result: task.result, history: task.history, events: task.events, steps }));
}

function check(valid, message = '项目数据格式无效，请检查 projects.json。') {
    if (!valid) throw new RequestError(message);
}

function text(value, field, limit = 256, optional = false) {
    check(typeof value === 'string' && value.isWellFormed() && !value.includes('\0') &&
        (optional || value.trim()) && Buffer.byteLength(value) <= limit, field + '格式无效或超过 ' + limit + ' 字节。');
    return value.trim();
}

function find(items, id) {
    const match = items.find(item => item.id === id);
    check(match, '找不到指定的项目、组、成员或任务，请刷新。');
    return match;
}

function skills(input = []) {
    check(Array.isArray(input) && input.length <= 12, '每名成员最多声明 12 项能力。');
    return [...new Set(input.map(skill => text(skill, '岗位能力', 96)))];
}

function group(id, name, parentId) {
    return { id, name, parentId, leadId: null, memberIds: [] };
}

// A project's seat keeps its own name and ID, including the ID referenced by
// old plans. A shared seat resolves its current configuration from the profile.
function resolveMember(projectId, member, profiles) {
    check(member.agentId === undefined || (typeof member.agentId === 'string' && member.agentId.length));
    const agentId = memberIdentity(projectId, member);
    const profile = profiles?.get(agentId);
    if (!profile) {
        check(member.agentId === undefined, '岗位引用的 Agent 不存在，请检查档案。');
        return member;
    }
    const { engine, instructions, skills } = profile;
    check(member.engine === undefined || member.engine === engine, '岗位与 Agent 档案的引擎不一致。');
    return { id: member.id, name: member.name, agentId, engine, instructions, skills, ...profiles.execution(profile) };
}

async function enroll(project, target, input, profiles) {
    let member;
    if (input.memberId !== undefined) {
        check(input.agentId === undefined, '请只选择一个岗位或 Agent。');
        member = find(project.members, input.memberId);
    } else if (input.agentId !== undefined) {
        check(typeof input.agentId === 'string' && profiles, '请选择有效的 Agent。');
        check(input.engine === undefined && input.instructions === undefined && input.skills === undefined,
            '复用 Agent 时只能设置岗位名称，职责和能力请在 Agent 档案中修改。');
        member = project.members.find(m => memberIdentity(project.id, m) === input.agentId);
        check(!member || input.name === undefined || member.name === text(input.name, '岗位名称'),
            '同一个 Agent 在项目中共用已有岗位名称。');
    }
    if (!member) {
        check(project.members.length < limits.members, '本项目已达到 128 名成员上限。');
        const config = input.agentId !== undefined ? await profiles.resolve(input.agentId, input.profileRevision) : input;
        const name = text(input.name === undefined ? config.name : input.name, '岗位名称');
        const engine = config.engine ?? 'offline';
        check(engines.includes(engine), '未知的执行引擎。');
        check(!project.members.some(m => m.name === name), '项目已有同名岗位，请更换岗位名称或选择已有成员。');
        const instructions = text(config.instructions ?? '', '岗位职责', 8192, true);
        member = { id: randomUUID(), name, engine, instructions, skills: skills(config.skills) };
        if (input.agentId !== undefined) member.agentId = input.agentId;
        project.members.push(member);
    }
    check(!target.memberIds.includes(member.id), '该成员已经在当前组。');
    // Do not promote an existing local Agent before membership checks pass.
    if (input.agentId !== undefined) await profiles.share(input.agentId, input.profileRevision);
    target.memberIds.push(member.id);
    target.leadId ??= member.id;
    return member.id;
}

// Groups are stored parent first. A project can delegate across its branches;
// a subgroup cannot include a sibling's seats or those of a different project.
function participants(project, groupId, memberIds) {
    check(Array.isArray(memberIds) && memberIds.length > 0 && memberIds.length <= limits.steps &&
        new Set(memberIds).size === memberIds.length, '请选择 1 到 8 名不同的成员。');
    const included = new Set([groupId]);
    const available = new Set();
    for (const node of project.groups) {
        if (included.has(node.parentId)) included.add(node.id);
        if (included.has(node.id)) for (const id of node.memberIds) available.add(id);
    }
    return memberIds.map(id => {
        check(available.has(id), '只能派工给当前组及下属组的成员。');
        return find(project.members, id);
    });
}

function plan(project, task, members) {
    const definition = {
        id: 'run-' + randomUUID(), name: project.name,
        steps: members.map(({ id, name, engine, instructions }, i) => {
            const goal = task.steps[i].goal;
            // Keep the native definition byte-for-byte stable for existing plans without goals.
            const brief = goal ? [instructions, '本次工单目标\n' + goal].filter(Boolean).join('\n\n') : instructions;
            check(Buffer.byteLength(brief) <= 8192, '岗位职责与本次工单目标合计过长，请缩短目标。');
            return {
                name: 'step-' + (i + 1), role: id, action: 'step-' + (i + 1), decision: 'approved',
                members: [{ id, label: name, engine, instructions: brief, ...executionMode(members[i]),
                    ...(members[i].delegation && goal && { goal }) }],
            };
        }),
    };
    const revision = createHash('sha256').update(JSON.stringify([
        project.id, task.id, task.groupId, task.text, definition.steps,
    ])).digest('hex');
    return { definition, revision };
}

function fail(task, message) {
    task.stage = 'failed';
    task.error = message;
    for (const step of task.steps) {
        if (step.status === 'running') step.status = 'failed';
        if (step.status === 'pending') step.status = 'cancelled';
    }
}

function withdraw(task) {
    task.stage = 'withdrawn';
    for (const step of task.steps) if (step.status !== 'succeeded') step.status = 'cancelled';
}

// Native command success alone does not mean a delivery passed workflow checks.
// The workflow cursor advances only after accepting evidence for that step.
function applySnapshot(task, state) {
    const order = find(state.tasks, task.id);
    check(Number.isInteger(order.step) && task.steps[order.step] &&
        [...terminal, 'waiting', 'running'].includes(order.stage));
    // Validate the whole update before accepting its output or moving the cursor.
    const receipts = task.steps.map((step, index) => {
        if (index >= order.step && order.stage !== 'done') return;
        if (step.delegation) {
            const row = order.history.find(item => item.target === step.memberId && item.status === 'succeeded');
            return verifiedDelegates(step.delegation, row);
        }
        if (step.nativeTeam) return { children: childrenOf(order.history.find(item =>
            item.target === step.memberId && item.nativeTeam)?.nativeTeam) };
    });
    task.stage = order.stage === 'waiting' ? 'running' : order.stage;
    task.result = order.result;
    task.history = order.history.map(({ id, target, status }) => ({ id, target, status }));
    for (const [index, step] of task.steps.entries()) {
        if (index < order.step || task.stage === 'done') {
            step.status = 'succeeded';
            if (receipts[index]) Object.assign(step, receipts[index]);
        } else if (task.stage === 'withdrawn') step.status = 'cancelled';
        else if (index > order.step) step.status = task.stage === 'running' ? 'pending' : 'cancelled';
        else step.status = task.stage; // running, rejected or failed
    }
    if (task.stage === 'failed') task.error = engineError(order.history.at(-1)?.code) ??
        '成员执行失败或交付格式不正确，请检查引擎及岗位配置。';
}

function validateList(items, max) {
    check(Array.isArray(items) && items.length <= max);
    const ids = new Set();
    for (const item of items) {
        check(typeof item?.id === 'string' && /^[0-9a-f-]{36}$/.test(item.id) && !ids.has(item.id));
        ids.add(item.id);
    }
    return ids;
}

function restore(data, profiles) {
    check(data?.version === 1);
    validateList(data.projects, limits.projects);
    let interrupted = false;
    for (const project of data.projects) {
        text(project.name, '项目名称');
        const members = validateList(project.members, limits.members);
        const groups = validateList(project.groups, limits.groups);
        validateList(project.tasks, Infinity);
        if (project.workflows !== undefined) {
            validateList(project.workflows, 64);
            for (const flow of project.workflows) {
                check(groups.has(flow.groupId) && typeof flow.active === 'boolean' && Array.isArray(flow.tags) &&
                    flow.tags.length <= 8 && Number.isInteger(flow.version) && flow.version > 0);
                text(flow.name, '工作流名称', 96);
                for (const tag of flow.tags) text(tag, '匹配词', 64);
                check(Array.isArray(flow.steps) && flow.steps.length > 0 && flow.steps.length <= limits.steps);
                flow.steps.forEach((step, index) => {
                    check(step.id === 'D' + (index + 1) && Array.isArray(step.after) && step.after.every(id =>
                        flow.steps.slice(0, index).some(prior => prior.id === id)));
                    text(step.module, '模块名称', 96);
                    text(step.goal, '通用分工', 1024);
                    text(step.acceptance, '验收要求', 1024);
                    text(step.lesson, '岗位经验', 1024, true);
                });
            }
        }
        // Repair only versions written by the first partial-rework build.
        // Keep strict validation for unrelated damage and broken links.
        const byId = new Map(project.tasks.map(t => [t.id, t]));
        for (const task of project.tasks) {
            if (task.mode !== 'auto') continue;
            if (task.stage === 'clarification_required' && task.nextId &&
                byId.get(task.nextId)?.parentId === task.id && !task.steps?.length) {
                task.stage = 'withdrawn';
                interrupted = true;
            }
            const parent = byId.get(task.parentId);
            if (!task.reworkScope || !parent || parent.nextId !== task.id || task.planId) continue;
            task.planId = 'plan_' + randomUUID();
            if (parent.conversationId) task.conversationId = parent.conversationId;
            for (const step of task.steps) {
                if (step.status === 'succeeded') continue;
                for (const key of ['children', 'delegated', 'coordination', 'progress', 'progressId']) delete step[key];
            }
            interrupted = true;
        }
        verifyVersions(project.tasks);
        verifySubmissions(project);
        project.members = project.members.map(m => resolveMember(project.id, m, profiles));
        check(new Set(project.members.map(m => memberIdentity(project.id, m))).size === members.size);
        for (const member of project.members) {
            text(member.name, '岗位名称');
            text(member.instructions, '岗位职责', 8192, true);
            check(engines.includes(member.engine));
            member.skills = skills(member.skills);
        }
        check(project.groups[0]?.id === project.id);
        const seen = new Set();
        for (const node of project.groups) {
            text(node.name, '组名');
            check(seen.size ? seen.has(node.parentId) : node.parentId === null);
            seen.add(node.id);
            check(Array.isArray(node.memberIds) && node.memberIds.every(id => members.has(id)) &&
                new Set(node.memberIds).size === node.memberIds.length &&
                (node.memberIds.length ? node.memberIds.includes(node.leadId) : node.leadId === null));
        }
        for (const task of project.tasks) {
            const extraStages = task.mode === 'auto'
                ? ['planning', 'review', 'clarification_required', 'waiting_human_review', 'contract_ready', 'verification_error']
                : [];
            check(groups.has(task.groupId) && [...terminal, 'pending', 'running', ...extraStages].includes(task.stage) &&
                typeof task.result === 'string' && typeof task.revision === 'string' &&
                (task.conversationId === undefined || (typeof task.conversationId === 'string' &&
                    /^[0-9a-f-]{36}$/.test(task.conversationId))) &&
                typeof task.createdAt === 'string' && Number.isFinite(Date.parse(task.createdAt)) &&
                (task.leadName === undefined || typeof task.leadName === 'string') &&
                (task.detached === undefined || (task.detached === true && closed(task))) &&
                Array.isArray(task.steps) && task.steps.length <= limits.steps && task.steps.every(step => step &&
                    (task.detached ? typeof step.memberId === 'string' && /^[0-9a-f-]{36}$/.test(step.memberId) &&
                        typeof step.name === 'string' && engines.includes(step.engine) : members.has(step.memberId))));
            for (const step of task.steps) {
                check(step.profileId === undefined || validProfileId(step.profileId));
                const delivered = ['succeeded', 'waiting_review'].includes(step.status) || !!step.receiptVerified;
                checkRecord(step, delivered);
                restoreProgress(step);
                check(step.nativeTeam === undefined || (step.nativeTeam === true && step.engine !== 'offline'));
                if (step.nativeTeam && delivered) childrenOf(step);
                else check(step.children === undefined);
            }
            text(task.text, '任务', 8192);
            if (task.mode === 'auto') {
                if (restoreAutomatic(project, task)) interrupted = true;
                continue;
            }
            check(task.steps.length > 0);
            const roster = task.detached ? task.steps : participants(project, task.groupId, task.steps.map(s => s.memberId));
            check(task.steps.every((step, i) => step.name === roster[i].name && step.engine === roster[i].engine &&
                ['pending', 'running', 'succeeded', 'failed', 'cancelled', 'rejected'].includes(step.status)));
            for (const step of task.steps) {
                step.goal = step.goal === undefined ? '' : text(step.goal, '工单目标', 2048, true);
            }
            if (task.stage === 'running') {
                fail(task, '服务重启前未收到执行结果。为避免重复派工，任务未自动重试。');
                interrupted = true;
            }
        }
    }
    return interrupted;
}

// All operations, including ticks, run inside the Hub service's ordered queue.
export function createProjects({ dataDir, host, capabilities, resources, hasConversation, profiles, progress, verifiers }) {
    const file = jsonFile(dataDir, 'projects.json');
    const recovery = jsonFile(dataDir, 'project-recovery.json');
    let commitId;
    let projects;
    let archives = [];
    let retry;
    const runs = new Map();
    const store = createArtifactStore({ dataDir });
    const roleSessions = createRoleSessions({host, capabilities});
    const dispatch = createDispatch({ host, capabilities, runs, save, resources, profiles, progress, store, verifiers, roleSessions });
    let sweepAt = 0;
    let storageError;

    async function sweepArtifacts() {
        try {
            const steps = projects.flatMap(p => p.tasks.flatMap(t => t.steps));
            const refs = steps.map(s => s.artifactRef).filter(Boolean);
            const attempts = projects.flatMap(p => p.tasks.filter(active).flatMap(t =>
                t.steps.map(s => s.attemptId).filter(Boolean)));
            await store.sweep({ refs, attempts });
            sweepAt = Date.now() + 86400000;
            storageError = undefined;
        } catch {
            sweepAt = Date.now() + 60000;
            storageError = '无法核对产物库，已暂停清理，请检查本机存储。';
        }
    }

    function resolve(next) {
        return profiles ? next.map(project => ({
            ...project, members: project.members.map(m => resolveMember(project.id, m, profiles)),
        })) : next;
    }

    async function load() {
        await profiles?.load();
        if (projects) {
            projects = resolve(projects);
            return;
        }
        let data = await file.read({ version: 1, projects: [] });
        commitId = data.commitId;
        const journal = await recovery.read(null);
        // A frozen receipt may replace only the exact snapshot which launched
        // its batch. Never replay a receipt over another edit or a restored backup.
        const recover = !!commitId && journal?.base === commitId;
        if (recover) data = journal.data;
        archives = validateArchives(data?.archives ?? []);
        if (restore(data, profiles) || recover) await save(data.projects);
        else projects = data.projects;
        if (journal) await recovery.remove().catch(() => {});
    }

    async function identities() {
        await load();
        return projects.flatMap(project => project.members.map(member => ({
            id: memberIdentity(project.id, member), name: member.name, engine: member.engine,
            instructions: member.instructions, skills: member.skills,
            projectId: project.id, projectName: project.name, memberId: member.id,
        })));
    }

    async function agents() {
        return (await identities()).map(row => ({
            scope: row.id, label: row.projectName + ' · ' + row.name, engine: row.engine,
        }));
    }

    function publish(current) {
        const working = new Set(projects?.flatMap(p => p.tasks.filter(active).map(t => t.id)));
        const finished = current.flatMap(p => p.tasks.filter(t => working.has(t.id) && !active(t))
            .map(({ id, stage }) => ({ id, stage })));
        projects = current;
        retry = undefined;
        progress?.committed('project', finished);
    }

    async function flush() {
        if (!retry) return;
        const frozen = retry;
        await file.write(frozen.data);
        commitId = frozen.data.commitId;
        publish(resolve(frozen.current));
        await recovery.remove().catch(() => {});
        for (const task of frozen.finished) await settle(task);
        await advanceWaves(frozen.finished);
    }

    async function save(next, index = archives) {
        // Sharing can promote a seat in a different project in this same request.
        // Store only references for shared seats, preserving standalone records.
        const current = resolve(next);
        const records = current.map(project => ({
            ...project, members: project.members.map(m => m.agentId === undefined ? m :
                { id: m.id, name: m.name, agentId: m.agentId }),
        }));
        const data = { version: 1, commitId: randomUUID(), projects: records, ...(index.length && { archives: index }) };
        // Drop only uncommitted progress when this optional metadata would
        // keep the delivery from fitting in the existing project store.
        const reserve = records.reduce((total, p) => total + p.tasks.reduce((n, task) => n + outstanding(task), 0), 0);
        const fits = () => bytes(data) + reserve <= projectBytes;
        if (!fits()) {
            for (const project of records) for (const task of project.tasks) {
                if (!runs.has(task.id)) continue;
                const before = projects.find(p => p.id === project.id)?.tasks.find(t => t.id === task.id);
                task.steps.forEach((row, i) => {
                    if (row.progress && !before?.steps[i]?.progress) delete row.progress;
                });
            }
            check(fits(), '项目记录空间不足，无法保证保存交付。请先归档已结束的任务或项目。');
        }
        try { await file.write(data); }
        catch (error) {
            // A worker may already have finished a paid request. Freeze its
            // result, release the host slot and retry only the local write.
            // Batch startup can also fail after saving the intent, before
            // the host hands us a session. Its rollback needs the same retry.
            const running = new Set(projects?.flatMap(p => p.tasks.filter(active).map(t => t.id)));
            const finished = current.flatMap(p => p.tasks).filter(t => running.has(t.id) && (!active(t) || t.nextWave));
            if (!finished.length) throw error;
            retry = { current, data, finished };
            try {
                await recovery.write({ base: commitId, data });
                for (const task of finished) await settle(task);
            } catch {
                // Even the fallback directory is unwritable. Retain both the
                // frozen in-memory receipts and live host slots until flush.
            }
            throw new RequestError(saveError);
        }
        commitId = data.commitId;
        archives = index;
        publish(current);
    }

    // Detach before deleting a chat so even an interruption leaves every task
    // accessible through its project. Neither approvals nor native runs change.
    async function detachConversation(id, keepTasks) {
        await flush();
        await load();
        if (!projects.some(project => project.tasks.some(task => task.conversationId === id))) return;
        check(keepTasks === true, '此会话关联了团队任务，请确认仅删除单聊记录并在项目中保留任务。');
        const previous = projects;
        const next = structuredClone(projects);
        for (const project of next) for (const task of project.tasks) {
            if (task.conversationId === id) delete task.conversationId;
        }
        await save(next);
        await roleSessions.clear(id);
        return () => save(previous);
    }

    async function stop(id) {
        progress?.end(id);
        try { await host.call({ op: 'stop', id }); } catch { /* Host may already have exited. */ }
    }

    async function refresh(task, op = 'status') {
        const id = runs.get(task.id);
        check(id, '找不到此任务的执行会话。');
        try {
            const request = { op, id, task: task.id };
            if (op === 'dispatch') Object.assign(request, { method: '', text: task.text });
            const state = await host.call(request).catch(error => {
                // A late cancellation must not replace a result that already settled.
                if (op === 'cancel') return host.call({ op: 'status', id });
                throw error;
            });
            applySnapshot(task, state);
        } catch {
            fail(task, '执行会话中断，请检查宿主状态。任务未自动重试。');
        }
        progress?.capture(id, task.steps);
    }

    async function settle(task) {
        if (task.mode === 'auto') return dispatch.settle(task);
        if (!runs.has(task.id) || task.stage === 'running') return;
        await stop(runs.get(task.id));
        runs.delete(task.id);
    }

    async function poll(source = projects) {
        if (!runs.size) return;
        // Copy only the few live tasks. Idle historical projects can be much larger.
        const changes = new Map();
        for (const project of source) for (const task of project.tasks) {
            if (!runs.has(task.id) || retry?.finished.some(t => t.id === task.id)) continue;
            const updated = structuredClone(task);
            if (task.mode === 'auto') await dispatch.refresh(project, updated);
            else await refresh(updated);
            if (JSON.stringify(updated) !== JSON.stringify(task)) changes.set(task.id, updated);
        }
        if (!changes.size) return;
        await save(source.map(project => ({
            ...project, tasks: project.tasks.map(task => changes.get(task.id) ?? task),
        })));
        for (const task of changes.values()) await settle(task);
        await advanceWaves(changes.values());
    }

    async function advanceWaves(tasks) {
        // Never start a successor from a volatile snapshot. Each wave uses
        // the latest committed version, including changes from other projects.
        for (const task of tasks) {
            if (!task.nextWave || task.stage !== 'running') continue;
            const next = structuredClone(projects);
            const owner = next.find(p => p.tasks.some(t => t.id === task.id));
            await dispatch.advance(next, owner, owner.tasks.find(t => t.id === task.id));
        }
    }

    async function approve(next, project, task, input) {
        check(task.stage === 'pending', '任务已处理，请勿重复批准。');
        const members = participants(project, task.groupId, task.steps.map(s => s.memberId));
        const { definition, revision } = plan(project, task, members);
        check(task.revision === revision && (input.revision === undefined || input.revision === revision),
            '方案已变化，请重新核对并发起任务。');
        if (members.some(m => m.model || m.delegation)) check(input.revision === revision, '请核对当前方案并确认。');
        confirmNative(capabilities, input, members);
        confirmDelegation(capabilities, input, members);
        const targets = definition.steps.flatMap(step => step.members);
        expandTeams(targets, profiles);
        if (members.some(m => m.engine !== 'offline')) {
            check(capabilities.acp, '此构建未启用 ACP，无法运行外部引擎。');
            check(input.confirm === true, '请确认发送任务和岗位职责给外部引擎。');
            if (input.includeContext === true) {
                await attachMemberContext(resources, project, targets, input.contextRevision);
            }
        }
        try {
            await host.call({ op: 'start', definition });
        } catch (error) {
            if (error.message === 'team already running or four active teams reached') {
                throw new RequestError('已有 4 个团队或工单在运行，稍后可再次批准。');
            }
            throw error;
        }
        task.stage = 'running';
        task.steps[0].status = 'running';
        // Commit intent before dispatch. A restart must never replay a paid external call.
        try { await save(next); }
        catch (error) { await stop(definition.id); throw error; }
        runs.set(task.id, definition.id);
        progress?.begin(definition.id, task.id, task.steps);
        const updated = structuredClone(task);
        await refresh(updated, 'dispatch');
        await save(next.map(item => item !== project ? item : {
            ...project, tasks: project.tasks.map(row => row === task ? updated : row),
        }));
        await settle(updated);
    }

    async function handle(input) {
        const { op } = input;
        if (retry) {
            try { await flush(); }
            catch {
                // Keep draining other sessions while the disk is blocked.
                // Merge their receipts into the same frozen state.
                if (runs.size && (op === 'project.list' || op === 'project.tick')) {
                    try { await poll(retry.current); }
                    catch (error) { if (!retry) throw error; }
                }
                if (retry && op === 'project.list') return { projects, saveError };
                if (retry) throw new RequestError(saveError);
            }
        }
        if ((op === 'project.list' || op === 'project.tick') && Date.now() >= sweepAt) {
            await load();
            await sweepArtifacts();
        }
        if (op === 'project.tick') {
            if (runs.size) await load();
            await poll();
            return null;
        }
        await load();
        if (op === 'project.archived') return readArchive(dataDir, archives, input.id);
        if (op === 'project.artifact') {
            const archive = input.archiveId && await readArchive(dataDir, archives, input.archiveId);
            const owner = archive ? { ...archive, id: archive.projectId } : find(projects, input.projectId);
            check(owner.id === input.projectId, '产物不属于该项目。');
            const task = find(owner.tasks, input.taskId);
            const step = find(task.steps, input.stepId);
            check(step.artifactRef && step.artifactRef === input.artifactRef, '产物与任务不匹配。');
            return { content: await readDelivery(store, owner, task, step) };
        }
        if (op === 'project.list') {
            try { await poll(); }
            catch (error) {
                if (retry) return { projects, saveError };
                throw error;
            }
            return { projects };
        }

        const next = structuredClone(projects);
        if (op === 'project.create') {
            check(next.length < limits.projects, '最多可创建 32 个项目。');
            const id = randomUUID();
            const name = text(input.name, '项目名称');
            check(!next.some(item => item.name === name), '项目名已存在。');
            const root = group(id, name, null);
            const project = { id, name, groups: [root], members: [], tasks: [] };
            if (input.assistant != null) await enroll(project, root, input.assistant, profiles);
            next.unshift(project);
            await save(next);
            return { projects, projectId: id, groupId: id };
        }

        const project = find(next, input.projectId);
        const selected = { projectId: project.id };
        if (op === 'project.role_clear') {
            check(input.confirm === true && typeof input.conversationId === 'string' &&
                project.tasks.some(task => task.conversationId === input.conversationId), '请确认清理当前项目会话的岗位记忆。');
            await roleSessions.clear(input.conversationId,project.id);
            return { projects, ...selected };
        }
        if (op === 'project.workflow_save') {
            const task = find(project.tasks, input.taskId);
            check(input.groupId === task.groupId && (input.conversationId === undefined ||
                input.conversationId === task.conversationId), '任务与会话或工作组不匹配。');
            check(canLearn(task), '只能从已验收的标准 V2 工单保存工作流。');
            await dispatch.validateResults(project, task);
            const workflowId = saveWorkflow(project, task, input, text);
            await save(next);
            return { projects, ...selected, groupId: task.groupId, taskId: task.id, workflowId };
        }
        if (op === 'project.workflow_state') {
            changeWorkflow(project, input);
            await save(next);
            return { projects, ...selected };
        }
        if (op === 'project.archive' || op === 'project.archiveTasks') {
            check(input.confirm === true, '请先确认归档。');
            const entire = op === 'project.archive';
            const before = project.tasks;
            const entry = await archive(dataDir, project, resources, entire);
            const refs = before.filter(t => !project.tasks.includes(t)).flatMap(t => t.steps.map(s => s.artifactRef)).filter(Boolean);
            if (refs.length) await store.archiveRefs(project.id, refs);
            const kept = entire ? next.filter(p => p !== project) : next;
            await save(kept, [entry, ...archives]);
            await sweepArtifacts();
            return { projects, projectId: entire ? projects[0]?.id : project.id, archiveId: entry.id };
        }
        let creationId;
        if (op === 'project.auto' || op === 'project.propose') {
            if (input.conversationId !== undefined) {
                check(await hasConversation?.(input.conversationId), '找不到关联会话，请刷新。');
            }
            const submission = beginSubmission(next, project, input);
            creationId = submission.taskId;
            if (submission.replayed) {
                return { projects, ...selected, groupId: input.groupId, taskId: creationId, replayed: true };
            }
        }
        if (op === 'project.organization') {
            check(typeof input.enabled === 'boolean');
            if (input.enabled) check(capabilities.verifiedBatch?.version === 1 &&
                capabilities.segmentedBatch?.version === 1, '请先升级执行宿主。');
            project.intelligent = input.enabled;
            await save(next);
            return { projects, ...selected, groupId: input.groupId };
        }
        if (['project.auto', 'project.review', 'project.revise', 'project.approve', 'project.cancel', 'project.rework_partial',
            'project.node_review', 'project.continue', 'project.rollback', 'project.recheck'].includes(op)) {
            const task = op === 'project.auto' ? undefined : find(project.tasks, input.taskId);
            if (task && input.conversationId !== undefined) {
                check(task.conversationId === input.conversationId, '任务不属于当前会话，请刷新。');
            }
            if (!task || task.mode === 'auto') {
                if (task) {
                    const decision = beginDecision(next, task, input);
                    if (decision.replayed) return { projects, ...selected, ...decision, groupId: task.groupId };
                    creationId = decision.taskId;
                }
                const chosen = await dispatch.handle(next, project, input, task, text, creationId);
                return { projects, ...selected, taskId: chosen.id, groupId: chosen.groupId };
            }
        }
        if (op === 'project.group') {
            check(project.groups.length < limits.groups, '本项目最多可包含 64 个组。');
            const parent = find(project.groups, input.parentId);
            const name = text(input.name, '组名');
            check(!project.groups.some(node => node.parentId === parent.id && node.name === name), '同级工作组已存在。');
            const node = group(randomUUID(), name, parent.id);
            if (input.memberId !== undefined || input.agentId !== undefined) {
                selected.memberId = await enroll(project, node, { ...input, name: input.memberName }, profiles);
            }
            project.groups.push(node);
            selected.groupId = node.id;
        } else if (op === 'project.leave') {
            const node = find(project.groups, input.groupId);
            await leaveGroup(project, node, find(project.members, input.memberId), input, resources);
            selected.groupId = node.id;
        } else if (op === 'project.add' || op === 'project.lead') {
            const node = find(project.groups, input.groupId);
            selected.groupId = node.id;
            if (op === 'project.add') selected.memberId = await enroll(project, node, input, profiles);
            else {
                check(node.memberIds.includes(input.memberId), '只能将本组成员设为负责人。');
                selected.memberId = node.leadId = input.memberId;
            }
        } else if (op === 'project.skills') {
            const member = find(project.members, input.memberId);
            member.skills = skills(input.skills);
            selected.memberId = member.id;
            if (member.agentId !== undefined) {
                await profiles.configure(member.agentId, { skills: member.skills, revision: input.profileRevision });
                await load();
                return { projects, ...selected };
            }
            if (input.profileRevision !== undefined) {
                check(profiles, '无法校验 Agent 配置。');
                await profiles.resolve(memberIdentity(project.id, member), input.profileRevision);
            }
        } else if (op === 'project.propose') {
            const { id: groupId, leadId } = find(project.groups, input.groupId);
            const members = participants(project, groupId, input.memberIds);
            const goals = input.goals === undefined ? members.map(() => '') : input.goals;
            check(Array.isArray(goals) && goals.length === members.length, '工单目标应与派工成员一一对应。');
            const task = {
                id: creationId, groupId, text: text(input.text, '任务', 8192),
                createdAt: new Date().toISOString(), stage: 'pending', result: '', history: [],
                steps: members.map(({ id, name, engine }, i) => ({
                    profileId: memberIdentity(project.id, members[i]),
                    memberId: id, name, engine, ...executionMode(members[i]), goal: text(goals[i], '工单目标', 2048, true), status: 'pending',
                })),
            };
            if (input.conversationId !== undefined) task.conversationId = input.conversationId;
            if (leadId) task.leadName = find(project.members, leadId).name;
            const { definition, revision } = plan(project, task, members);
            expandTeams(definition.steps.flatMap(step => step.members), profiles);
            await host.call({ op: 'plan', definition });
            task.revision = revision;
            project.tasks.unshift(task);
            Object.assign(selected, { taskId: task.id, groupId });
        } else if (op === 'project.approve' || op === 'project.cancel') {
            const task = find(project.tasks, input.taskId);
            Object.assign(selected, { taskId: task.id, groupId: task.groupId });
            if (op === 'project.approve') {
                await approve(next, project, task, input);
            } else {
                check(task.stage === 'pending' || task.stage === 'running', '任务已结束。');
                if (task.stage === 'pending') withdraw(task);
                else await refresh(task, 'cancel');
                await save(next);
                await settle(task);
            }
            return { projects, ...selected };
        } else throw new RequestError('未知项目操作。');

        await save(next);
        return { projects, ...selected };
    }
    async function snapshot(input) {
        let result;
        try { result = await handle(input); }
        finally { await roleSessions.reconcile(projects); }
        if (result?.projects && archives.length) result.archives = archives;
        if (!result?.projects) return result;
        if (storageError) result.saveError ??= storageError;
        result.projects = result.projects.map(({ submissions, ...project }) => ({
            ...project,
            ...(project.workflows && { workflows: project.workflows.map(flow =>
                ({ ...flow, stale: !available(project, flow) })) }),
            groups: project.groups.map(group => {
                const lead = project.members.find(m => m.id === group.leadId);
                if (!lead || lead.engine === 'offline') return group;
                return { ...group, plannerRevision: plannerRevision(project, group, lead) };
            }),
            tasks: project.tasks.map(({ decisions, ...task }) => {
                if (project.intelligent && canLearn(task) &&
                    !project.workflows?.some(flow => flow.sourceTaskId === task.id)) task.canLearn = true;
                if (staleProposal(project, task)) return { ...task, stale: true };
                const offer = roleSessions.offer(project,task);
                if (offer) task.roleOffer = offer;
                if (roleSessions.visible(project,task)) task.hasRoleMemory = true;
                const run = runs.get(task.id);
                if (!run || !progress) return task;
                return { ...task, steps: progress.view(run.id ?? run, task.steps) };
            }),
        }));
        return result;
    }
    const referencesConversation = id => [projects, retry?.current].some(rows =>
        rows?.some(project => project.tasks.some(task => task.conversationId === id)));
    return Object.assign(snapshot, { agents, identities, detachConversation, referencesConversation,
        unfinished: () => runs.size + (retry ? 1 : 0) });
}
