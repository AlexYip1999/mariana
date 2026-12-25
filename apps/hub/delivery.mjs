import { createHash, randomUUID } from 'node:crypto';
import { RequestError } from './native.mjs';
import { executionMode } from './subteams.mjs';
import { filterHandoffPayload, contractDigest, requiresReview } from './organization-v2.mjs';
import { MAX_ARTIFACT_BYTES } from './artifacts.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (ok, message) => { if (!ok) throw new RequestError(message); };
export const configuration = member => digest([member.id, member.agentId, member.engine,
    member.instructions, member.skills, executionMode(member)]);

export function observe(task, step, phase) {
    const attemptId = randomUUID();
    const source = step ?? task.planner;
    if (step) step.attemptId = attemptId;
    (task.observations ??= []).push({
        rootTaskId: task.rootTaskId, planId: task.planId ?? null, nodeId: step?.nodeId ?? null,
        order: step?.id ?? null, attemptId, phase, engine: source.engine,
        requestedModel: source.model ?? null, actualModel: null, effort: null,
        usage: null, usageSource: 'unknown', startedAt: new Date().toISOString(), status: 'running',
    });
    return attemptId;
}

export function finishObservation(task, id, status, verification) {
    const item = task.observations?.find(o => o.attemptId === id);
    if (!item) return;
    if (item.status === 'running') item.durationMs = Math.max(0, Date.now() - Date.parse(item.startedAt));
    item.status = status;
    if (verification) item.verification = verification.status;
}

// Only the host's verified receipts attest child execution. A nested execution
// cannot supply its own time or usage if the host did not report those fields.
export function observeChildren(task, step) {
    const jobs = step.coordination?.decisions.flatMap(decision => decision.jobs) ?? [];
    for (const agentId of step.delegated ?? step.children ?? []) {
        const member = step.delegation?.members.find(m => m.agentId === agentId);
        const count = jobs.find(job => job.agentId === agentId)?.attempts ?? 1;
        for (let i = 0; i < count; i++) {
            task.observations.push({
                rootTaskId: task.rootTaskId, planId: task.planId, nodeId: step.nodeId, order: step.id,
                attemptId: randomUUID(), parentAttemptId: step.attemptId, agentId,
                phase: i ? 'child_rework' : 'child', engine: member?.engine ?? step.engine,
                requestedModel: member?.model ?? null, actualModel: null, effort: null,
                usage: null, usageSource: 'unknown', durationMs: null,
                status: i + 1 < count ? 'returned' : 'succeeded',
            });
        }
    }
}

const scope = (project, task, step) => ({
    projectId: project.id, rootTaskId: task.rootTaskId, planId: step.sourcePlanId ?? task.planId,
    nodeId: step.nodeId, attemptId: step.attemptId,
});

export async function readDelivery(store, project, task, step) {
    if (!step.artifactRef) return step.result;
    const { content, meta } = await store.get(step.artifactRef, scope(project, task, step));
    check(meta.hash === step.artifactHash, '产物内容已变化，请核对历史记录。');
    return content;
}

export async function receiveArtifact(host, store, run, project, task, step, row) {
    const total = row.artifactBytes;
    check(Number.isSafeInteger(total) && total > 0 && total <= MAX_ARTIFACT_BYTES, '产物字节数无效。');
    let content = '';
    for (let offset = 0; offset < total;) {
        const part = await host.call({ op: 'batch.artifact', id: run.id, segment: run.segment,
            nodeId: step.nodeId, attemptId: step.attemptId, offset });
        check(part.attemptId === step.attemptId && part.nodeId === step.nodeId && part.segment === run.segment &&
            part.offset === offset && part.total === total && typeof part.content === 'string' && part.content.isWellFormed(),
        '产物分块与当前执行尝试不匹配。');
        const length = Buffer.byteLength(part.content);
        check(length > 0 && length <= 16384 && offset + length <= total, '产物分块大小无效。');
        offset += length;
        content += part.content;
    }
    const saved = await store.put({ ...scope(project, task, step), content, kind: step.deliverable?.kind });
    Object.assign(step, { artifactRef: saved.artifactRef, artifactHash: saved.hash, artifactBytes: total });
    const { projectUsed, globalUsed, projectLimit, globalLimit, projectWarning, globalWarning } = saved;
    task.storage = { projectUsed, globalUsed, projectLimit, globalLimit, projectWarning, globalWarning };
    step.result = content.length > 2048 ? Array.from(content).slice(0, 1024).join('') + '…' : content;
    return content;
}

export function stampVerification(task, step, checkResult, content) {
    step.verification = { ...checkResult, rootTaskId: task.rootTaskId, planId: step.sourcePlanId ?? task.planId,
        nodeId: step.nodeId, attemptId: step.attemptId, inputDigest: step.inputDigest,
        configDigest: step.configDigest, contractDigest: contractDigest(task.sharedContract),
        outputDigest: digest(content), verifiedAt: new Date().toISOString() };
}

export function validProof(task, step, content) {
    const proof = step.verification;
    return !!step.attemptId && !!step.nodeId && !!step.configDigest && proof?.status === 'passed' &&
        proof.rootTaskId === task.rootTaskId && proof.planId === (step.sourcePlanId ?? task.planId) &&
        proof.nodeId === step.nodeId && proof.attemptId === step.attemptId && proof.configDigest === step.configDigest &&
        !!step.inputDigest && proof.inputDigest === step.inputDigest && proof.outputDigest === digest(content) &&
        proof.contractDigest === contractDigest(task.sharedContract) &&
        ((task.schemaVersion === 2 ? requiresReview(step) : step.humanGate) ?
            proof.verifierId === 'human' && proof.reviewer === 'local-user' :
            !step.verifier || (proof.verifierId === step.verifier.id && proof.verifierVersion === step.verifier.version &&
                proof.ruleHash === step.verifier.hash));
}

export function inputDigest(task, step, evidence) {
    return digest([task.text, step.goal, step.acceptance, step.after, evidence, step.inputs, step.exports,
        step.deliverable, step.verifier, step.humanGate, step.contextRevision, contractDigest(task.sharedContract),
        ...(task.workflow ? [task.workflow, step.module, step.lesson] : []),
        ...(step.roleRun ? [step.roleRun] : [])]);
}

// A dependency is a scheduling constraint. Only the intersection of the
// declared export and the receiver's requested fields can cross a v2 edge.
export async function handoff(store, project, task, step) {
    const evidence = {}, upstream = Object.create(null);
    for (const id of step.after) {
        const prior = task.steps.find(s => s.id === id);
        check(prior?.status === 'succeeded', '前置验收尚未完成。');
        const content = await readDelivery(store, project, task, prior);
        check(validProof(task, prior, content), id + ' 缺少有效验收凭证。');
        if (task.schemaVersion !== 2) { evidence[id] = content; continue; }
        check(Array.isArray(step.inputs), step.id + ' 缺少交接声明，请重新拟单。');
        const input = step.inputs.find(i => i.from === id);
        if (!input) continue;
        const grant = prior.exports?.find(g => g.to === step.id);
        check(grant && prior.deliverable?.schema === input.schema && input.fields.every(f =>
            grant.fields.includes(f) && prior.deliverable.fields.includes(f)), id + ' 未授权本次交接。');
        const selected = filterHandoffPayload(content, input.fields);
        evidence[id] = JSON.stringify(selected);
        for (const [field, value] of Object.entries(selected)) {
            check(!Object.hasOwn(upstream, field) || digest(upstream[field]) === digest(value), '上游同名字段存在冲突。');
            upstream[field] = value;
        }
    }
    check(Buffer.byteLength(JSON.stringify(evidence)) <= 120000, '前置输入过长，请缩小授权字段范围。');
    return { evidence, upstream };
}

export async function verifyDelivery(verifiers, store, project, task, step, content) {
    const { upstream, evidence } = await handoff(store, project, task, step);
    // Legacy batches receive their dependency payload inside the host. Bind the
    // receipt to the same inputs as a verified wave before permitting reuse.
    step.inputDigest = inputDigest(task, step, evidence);
    const requiredFields = step.deliverable?.fields ?? [];
    let result = { verifierId: 'text', verifierVersion: '1', status: 'passed', publicFailures: [] };
    if ((requiredFields.length && step.deliverable?.kind !== 'text') || step.verifier?.id === 'schema-fields') {
        result = await verifiers.execute({ id: 'schema-fields', payload: content, requiredFields });
    }
    if (result.status === 'passed' && step.verifier && !['human', 'schema-fields'].includes(step.verifier.id)) {
        result = await verifiers.execute({ ...step.verifier, payload: content, upstream, requiredFields });
    }
    if (result.status !== 'passed') {
        step.status = 'failed';
        step.error = result.publicFailures?.join('；') || result.error || '独立验收未通过';
    } else if (task.schemaVersion === 2 ? requiresReview(step) : step.humanGate) {
        step.status = 'waiting_review';
        result = { ...result, status: 'waiting', verifierId: 'human', verifierVersion: '1' };
    } else step.status = 'succeeded';
    if (step.verifier?.hash) result.ruleHash = step.verifier.hash;
    stampVerification(task, step, result, content);
    finishObservation(task, step.attemptId, step.status, step.verification);
}
