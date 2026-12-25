import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { RequestError } from './native.mjs';
import { memberIdentity } from './resources.mjs';
import { jsonFile } from './storage.mjs';

function check(valid, message) {
    if (!valid) throw new RequestError(message);
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const closed = task => ['done', 'failed', 'rejected', 'withdrawn'].includes(task.stage);
export class SubmissionConflict extends RequestError {}

// Versions are stored newest first. A revision consumes bytes but never a
// second task slot. Verify the links before relying on them during archival.
export function verifyVersions(tasks) {
    const newer = new Map();
    const parents = new Map(tasks.map(t => [t.id, t]));
    let roots = 0;
    for (const task of tasks) {
        check(task.nextId === undefined || (closed(task) && newer.get(task.nextId)?.parentId === task.id),
            '任务历史关联无效，请检查项目记录。');
        if (task.parentId === undefined) roots++;
        else check(task.mode === 'auto' && parents.get(task.parentId)?.nextId === task.id,
            '任务版本关联无效，请检查项目记录。');
        newer.set(task.id, task);
    }
    check(roots <= 256, '项目任务超过上限。');
}

export function verifySubmissions(project) {
    const entries = project.submissions;
    if (entries === undefined) return; // Projects created before request tracking.
    const roots = new Set(project.tasks.filter(t => !t.parentId).map(t => t.id));
    check(entries && typeof entries === 'object' && !Array.isArray(entries) &&
        Object.entries(entries).every(([key, entry]) => uuid.test(key) && (entry === null ||
            (roots.has(entry?.taskId) && typeof entry.digest === 'string' && /^[\w-]{43}$/.test(entry.digest)))),
        '任务提交记录无效，请检查项目数据。');
}

// The Hub queue serializes this check and the subsequent atomic project save.
// Bind retries to the original target, content and consent, before consulting
// a potentially changed roster or counting this as a new task.
export function beginSubmission(projects, project, input) {
    const { requestId, op, projectId, groupId, conversationId, text } = input;
    // Legacy manual proposals only build a preview. All workbench submissions
    // and every automatic request (which can spend money) carry a request ID.
    const tracked = op === 'project.auto' || requestId !== undefined;
    let digest;
    if (tracked) {
        check(typeof requestId === 'string' && uuid.test(requestId), '缺少有效的任务请求标识，请刷新工作台后重新提交。');
        if (projects.some(p => (p !== project && p.submissions?.[requestId] !== undefined) ||
            p.tasks.some(t => t.decisions?.[requestId]))) {
            throw new SubmissionConflict('该请求标识已用于其他项目或操作，请核对原任务。');
        }
        const details = op === 'project.auto' ?
            [input.confirmPlanner, input.plannerId, input.plannerModel, input.plannerRevision,
                input.includeContext, input.contextRevision] : [input.memberIds, input.goals];
        if (op === 'project.auto' && input.schemaVersion !== undefined) details.push(input.schemaVersion);
        if (op === 'project.auto' && input.workflow !== undefined) details.push(['workflow', input.workflow]);
        digest = createHash('sha256').update(JSON.stringify([op, projectId, groupId, conversationId, text, details]))
            .digest('base64url');
        const prior = project.submissions?.[requestId];
        if (prior === null) throw new SubmissionConflict('此请求的任务已归档，请在「查看归档」中查阅。');
        if (prior) {
            if (prior.digest !== digest) {
                throw new SubmissionConflict('该请求标识已用于其他任务内容或确认信息，本次未新建。请核对原任务。');
            }
            return { taskId: prior.taskId, replayed: true };
        }
    }
    check(project.tasks.filter(task => !task.parentId).length < 256, '本项目已达到 256 个任务上限，请先归档已结束任务。');
    const taskId = randomUUID();
    // Only the private working copy is changed. A refused request consumes
    // neither an ID nor a slot. The first save binds the ID before dispatch.
    if (tracked) (project.submissions ??= {})[requestId] = { taskId, digest };
    return { taskId, replayed: false };
}

// Record the decision on the version being acted on, in the very same write
// as the transition. A lost response must never start another attempt.
export function beginDecision(projects, task, input) {
    if (input.requestId === undefined) return {};
    check(typeof input.requestId === 'string' && uuid.test(input.requestId), '请求标识无效。');
    const digest = createHash('sha256').update(JSON.stringify(Object.entries(input)
        .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
    for (const project of projects) {
        if (project.submissions?.[input.requestId] !== undefined) throw new SubmissionConflict('请求标识已用于创建任务。');
        const previous = project.tasks.find(t => t.decisions?.[input.requestId]);
        if (!previous) continue;
        const receipt = previous.decisions[input.requestId];
        if (previous.id !== task.id || receipt.digest !== digest) throw new SubmissionConflict('请求标识已用于不同操作，请核对任务。');
        return { replayed: true, taskId: receipt.taskId };
    }
    const creates = ['project.revise', 'project.rework_partial', 'project.rollback', 'project.continue'].includes(input.op) ||
        (input.op === 'project.review' && input.decision === 'rework');
    const taskId = creates ? randomUUID() : task.id;
    (task.decisions ??= {})[input.requestId] = { digest, taskId };
    return { taskId };
}

async function canRelease(project, member, resources) {
    if (member.agentId || !resources) return;
    check(!await resources.hasResources(memberIdentity(project.id, member)),
        '请先在 Agent 库保存「' + member.name + '」为共享档案，或解除该岗位的技能绑定并清除记忆。');
}

export async function leaveGroup(project, group, member, input, resources) {
    check(input.confirm === true && group.memberIds.includes(member.id), '请确认要移出的岗位和工作组。');
    const remaining = group.memberIds.filter(id => id !== member.id);
    const last = !project.groups.some(g => g !== group && g.memberIds.includes(member.id));
    const ancestors = new Set();
    const groups = new Map(project.groups.map(g => [g.id, g]));
    for (let g = group; g; g = groups.get(g.parentId)) ancestors.add(g.id);
    for (const task of project.tasks) {
        const involved = task.steps.some(step => step.memberId === member.id &&
            (last || (step.groupId ? step.groupId === group.id : ancestors.has(task.groupId))));
        if (involved || (task.stage === 'planning' && ancestors.has(task.groupId))) {
            check(closed(task), '该岗位涉及未结束的任务，请先完成或撤回任务。');
            // Backfill old receipts only while we can still verify the exact
            // seat. A similarly named replacement is never evidence of identity.
            for (const step of task.steps) {
                if (step.memberId === member.id) step.profileId ??= memberIdentity(project.id, member);
            }
            task.detached = true;
        }
    }
    if (group.leadId === member.id) {
        check(!remaining.length || remaining.includes(input.successorId), '请先指定本组的接任负责人。');
        group.leadId = remaining.length ? input.successorId : null;
    }
    group.memberIds = remaining;
    if (last) {
        await canRelease(project, member, resources);
        project.members = project.members.filter(m => m !== member);
    }
}

export function validateArchives(entries) {
    check(Array.isArray(entries) && entries.every(item => typeof item?.id === 'string' && uuid.test(item.id) &&
        typeof item.name === 'string' && Number.isInteger(item.count) && item.count >= 0 &&
        ['project', 'tasks'].includes(item.kind) && typeof item.at === 'string' && Number.isFinite(Date.parse(item.at))),
    '项目归档目录无效。');
    return entries;
}

function archiveFile(dataDir, id) {
    check(typeof id === 'string' && uuid.test(id), '归档标识无效。');
    return jsonFile(path.join(dataDir, 'archives', id), 'projects.json');
}

export async function readArchive(dataDir, entries, id) {
    const entry = entries.find(item => item.id === id);
    check(entry, '未找到该归档。');
    const snapshot = await archiveFile(dataDir, entry.id).read(null);
    const label = row => typeof row?.id === 'string' && typeof row.name === 'string';
    const strings = (row, keys) => keys.every(k => row[k] === undefined || typeof row[k] === 'string');
    check(snapshot?.id === id && snapshot.name === entry.name && snapshot.at === entry.at &&
        Array.isArray(snapshot.groups) && snapshot.groups.every(g => label(g) && Array.isArray(g.memberIds)) &&
        Array.isArray(snapshot.members) && snapshot.members.every(label) &&
        Array.isArray(snapshot.tasks) && snapshot.tasks.length === entry.count &&
        snapshot.tasks.every(t => t && closed(t) && typeof t.text === 'string' && typeof t.id === 'string' &&
            strings(t, ['feedback', 'result', 'error', 'reviewNote']) &&
            (t.events === undefined || (Array.isArray(t.events) && t.events.every(e => typeof e?.text === 'string'))) &&
            Array.isArray(t.steps) && t.steps.every(step => typeof step?.name === 'string' &&
                strings(step, ['id', 'goal', 'acceptance', 'result', 'error']))), '归档不可用，请检查本机数据。');
    verifyVersions(snapshot.tasks);
    return snapshot;
}

// Write the immutable copy first. The active data and its archive index
// switch together in the existing atomic projects.json write.
export async function archive(dataDir, project, resources, entire) {
    const keep = new Set();
    for (const task of project.tasks) {
        if (!closed(task) || keep.has(task.id)) {
            keep.add(task.id);
            if (task.parentId) keep.add(task.parentId);
        }
    }
    const tasks = project.tasks.filter(t => !keep.has(t.id));
    if (entire) {
        check(!keep.size, '项目有未结束的任务，请先完成或撤回。');
        for (const member of project.members) await canRelease(project, member, resources);
    } else check(tasks.length, '当前没有可归档的已结束任务。');
    const entry = { id: randomUUID(), projectId: project.id, name: project.name, at: new Date().toISOString(),
        kind: entire ? 'project' : 'tasks', count: tasks.length };
    const members = project.members.map(({ id, name, engine }) => ({ id, name, engine }));
    await archiveFile(dataDir, entry.id).write({ ...entry, groups: project.groups, members, tasks,
        ...(entire && project.workflows && { workflows: project.workflows }) });
    project.tasks = project.tasks.filter(t => keep.has(t.id));
    // Keep only the used keys for archived work. A delayed retry cannot
    // resurrect it, even after a restart.
    if (!entire) {
        for (const task of tasks) for (const key of Object.keys(task.decisions ?? {}))
            (project.submissions ??= {})[key] = null;
    }
    if (!entire && project.submissions) {
        for (const [key, entry] of Object.entries(project.submissions)) {
            if (entry && !keep.has(entry.taskId)) project.submissions[key] = null;
        }
    }
    return entry;
}
