import { randomUUID } from 'node:crypto';
import { configuration, digest, validProof } from './delivery.mjs';
import { RequestError } from './native.mjs';

const idleMs = 120_000;
const retentionMs = 30 * 60_000;
const maxCheckpoint = 4096;
const size = value => Buffer.byteLength(JSON.stringify(value));
const scope = (project, task, step) => digest([project.id, task.conversationId, task.groupId,
    step.groupId, step.memberId, step.profileId, step.module ?? step.name]);
const policy = step => digest([step.configDigest, step.engine, step.model, step.lesson, step.verifier]);
const lastStep = (project, entry) => project.tasks.find(task => task.id === entry.taskId)
    ?.steps.find(step => step.id === entry.stepId);

function eligible(project, task) {
    return project.intelligent && task.conversationId && task.schemaVersion === 2 && task.mode === 'auto' &&
        task.stage === 'pending' && !task.parentId && !task.sharedContract && task.strategy !== 'contract_first' &&
        task.steps.length > 0 && new Set(task.steps.map(step => step.memberId)).size === task.steps.length &&
        task.steps.every(step => step.status === 'pending' && step.humanGate && step.engine !== 'offline' &&
            !step.nativeTeam && !step.delegation && !step.deliverable && !step.after.length &&
            !step.inputs?.length && !step.exports?.length && !step.reused);
}

export function createRoleSessions({host, capabilities, now = Date.now}) {
    const entries = new Map();
    const limit = capabilities?.roleSessions?.version === 1 ? Math.min(8, capabilities.roleSessions.limit) : 0;

    async function sleep(entry) {
        if (!entry.key) return;
        const key = entry.key;
        delete entry.key;
        await host.call({op:'role.release', key}).catch(() => {});
    }

    async function discard(entry) {
        entries.delete(entry.scope);
        await sleep(entry);
    }

    async function clear(chatId, projectId) {
        for (const entry of entries.values()) {
            if (entry.chatId === chatId && (!projectId || entry.projectId === projectId)) await discard(entry);
        }
    }

    function visible(project, task) {
        return task.conversationId && [...entries.values()].some(entry =>
            entry.projectId === project.id && entry.chatId === task.conversationId && entry.taskId === task.id);
    }

    function previous(project, task, step) {
        const entry = entries.get(scope(project, task, step));
        if (entry?.ready && entry.policy === policy(step) && now() - entry.updated < retentionMs) return entry;
    }

    function offer(project, task) {
        if (!limit || !eligible(project, task) || task.steps.length > limit) return;
        const sources = [];
        for (const step of task.steps) {
            if (entries.get(scope(project, task, step))?.ready === false) return;
            const prior = previous(project, task, step);
            if (prior) sources.push({ id:step.id, name:step.name, taskId:prior.taskId, turns:prior.turns,
                stepId:prior.stepId, bytes:prior.bytes, sleeping:!prior.key });
        }
        return { sources, pin:digest([task.id, task.revision, sources]) };
    }

    function stage(project, task, selected, input) {
        if (input.roleSessionPin === undefined) {
            if (!entries.size || !task.conversationId) return;
            const obsolete = task.steps.map(step => entries.get(scope(project,task,step))).filter(item => item?.ready);
            return async () => { for (const entry of obsolete) await discard(entry); };
        }
        const approved = offer(project,task);
        if (!approved || input.roleSessionPin !== approved.pin || !input.confirm ||
            selected.length !== task.steps.length) {
            throw new RequestError('岗位会话或审批范围已变化，请刷新后重新核对。');
        }
        const reserved = task.steps.map((step,index) => {
            const row = selected[index];
            const auth = digest([input.includeContext === true, step.contextRevision, row.context, row.instructions]);
            const prior = previous(project,task,step);
            const matching = prior && prior.auth === auth;
            const last = matching && lastStep(project,prior);
            const bytes = size([task.text,step.goal,step.acceptance,step.id]) + 160;
            const fresh = bytes + size([row.instructions,row.context]) + 650;
            const ceiling = Math.min(16384, Math.max(6144, 3 * (fresh + (last ? Buffer.byteLength(last.result) : 0))));
            const warm = !!(last && prior.key && now() - prior.updated < idleMs && prior.bytes + bytes <= ceiling);
            const checkpoint = !warm && last && Buffer.byteLength(last.result) <= maxCheckpoint ? last.result : '';
            const key = warm ? prior.key : randomUUID();
            const mode = warm ? 'continue' : checkpoint ? 'checkpoint' : 'fresh';
            const source = warm || checkpoint ? { taskId:prior.taskId, stepId:prior.stepId,
                input:last.inputDigest, output:last.verification.outputDigest } : undefined;
            row.roleSession = { key, resume:warm, ...(checkpoint && { checkpoint }) };
            step.roleRun = { mode, ...(source && { source }), turns:warm ? prior.turns : 0 };
            return { scope:scope(project,task,step), projectId:project.id, chatId:task.conversationId,
                taskId:task.id, stepId:step.id, policy:policy(step), auth, key, ready:false,
                turns:step.roleRun.turns + 1, updated:now(), bytes:warm ? prior.bytes + bytes : fresh + size(checkpoint) };
        });
        const replacing = new Set(reserved.map(entry => entry.scope));
        const other = [...entries.values()].filter(entry => !replacing.has(entry.scope));
        const fixed = other.filter(entry => !entry.ready && entry.key).length;
        if (fixed + reserved.length > limit) throw new RequestError('常驻岗位已满，请先完成待审任务或不启用会话复用。');
        return async () => {
            for (const entry of reserved) {
                const prior = entries.get(entry.scope);
                if (prior && prior.key !== entry.key) await discard(prior);
                entries.set(entry.scope,entry);
            }
            const oldest = other.filter(entry => entry.ready).sort((left,right) => left.updated-right.updated);
            const warm = oldest.filter(entry => entry.key);
            for (const entry of warm.slice(0,Math.max(0,warm.length+fixed+reserved.length-limit))) await sleep(entry);
            for (const entry of oldest.slice(0,Math.max(0,entries.size-64))) await discard(entry);
        };
    }

    async function reconcile(projects) {
        for (const entry of entries.values()) {
            const project = projects?.find(item => item.id === entry.projectId);
            const task = project?.tasks.find(item => item.id === entry.taskId);
            const step = task?.steps.find(item => item.id === entry.stepId);
            const member = step && project.members.find(item => item.id === step.memberId);
            const age = now() - entry.updated;
            if (!project?.intelligent || !member || task.conversationId !== entry.chatId || task.detached ||
                step.configDigest !== configuration(member) || policy(step) !== entry.policy ||
                ['withdrawn','failed','rejected','pending','verification_error'].includes(task.stage)) {
                await discard(entry);
                continue;
            }
            if (task.stage === 'running') continue;
            if (age >= retentionMs) {
                await discard(entry);
                continue;
            }
            if (entry.key && age >= idleMs) await sleep(entry);
            if (entry.ready || task.stage !== 'done') continue;
            if (!validProof(task,step,step.result) || step.verification.reviewer !== 'local-user') {
                await discard(entry);
                continue;
            }
            entry.bytes += Buffer.byteLength(step.result);
            entry.ready = true;
            entry.updated = now();
            if (entry.key) {
                const status = await host.call({op:'role.status', key:entry.key}).catch(() => null);
                if (!status?.present || status.compact || entry.bytes >= 16384) await sleep(entry);
            }
        }
    }
    return { offer, stage, clear, reconcile, visible };
}
