import { createHash, randomUUID } from 'node:crypto';
import { RequestError } from './native.mjs';

function check(ok, message) {
    if (!ok) throw new RequestError(message);
}

const VALID_STRATEGIES = new Set([
    'clarification_required',
    'single_owner',
    'contract_first',
    'staged_dag',
    'parallel_contract',
]);

export function requiresReview(step) {
    return step.humanGate === true || !step.verifier || ['human', 'schema-fields'].includes(step.verifier.id);
}

// Assign stable cross-version nodeId for each logical step. Models are never allowed
// to supply or override nodeId. Only verified 1-to-1 continuations inherit prior nodeIds.
export function assignNodeIds(steps, priorSteps = []) {
    const identity = s => JSON.stringify([s.memberId, s.groupId, s.goal, s.acceptance,
        s.after, s.inputs, s.exports, s.deliverable, s.verifier, s.humanGate]);
    const continued = new Set();
    return steps.map(step => {
        check(step.nodeId === undefined, '模型不得自行指定或覆盖历史 nodeId。');
        let inherited;
        if (priorSteps.length) {
            const same = s => identity(s) === identity(step);
            const matches = priorSteps.filter(same);
            const candidate = matches[0];
            if (matches.length === 1 && candidate.nodeId && candidate.id === step.id &&
                steps.filter(same).length === 1 && step.after.every(id => continued.has(id))) {
                inherited = candidate.nodeId;
                continued.add(step.id);
            }
        }
        return {
            ...step,
            nodeId: inherited ?? ('node_' + randomUUID().replace(/-/g, '').slice(0, 12)),
        };
    });
}

// Parse and statically validate schemaVersion: 2 planner replies.
// Supports kind="plan" and kind="clarification".
export function parsePlanV2(rawString, roster, verifierRegistry = null, approvedContract) {
    check(typeof rawString === 'string' && Buffer.byteLength(rawString, 'utf8') <= 65536, '助理返回的方案格式无效或过长。');
    let obj;
    try { obj = JSON.parse(rawString); }
    catch { throw new RequestError('助理没有返回有效的 JSON 派工方案。'); }
    check(obj && typeof obj === 'object' && !Array.isArray(obj), '方案必须为 JSON 对象。');
    check(obj.schemaVersion === 2, '不支持的派工方案版本，请升级或检查宿主能力。');
    const keys = obj.kind === 'clarification' ? ['schemaVersion', 'kind', 'questions', 'rationale', 'steps'] :
        ['schemaVersion', 'kind', 'strategy', 'rationale', 'steps', 'sharedContract'];
    check(Object.keys(obj).every(k => keys.includes(k)), '规划协议包含未知字段。');

    if (obj.kind === 'clarification') {
        check(Array.isArray(obj.questions) && obj.questions.length > 0 && obj.questions.length <= 8 &&
            obj.questions.every(q => typeof q === 'string' && q.trim().length > 0),
        '澄清请求必须包含 1 到 8 个非空问题。');
        check(obj.steps === undefined || (Array.isArray(obj.steps) && obj.steps.length === 0),
            '澄清状态下不得包含可执行工单。');
        return {
            schemaVersion: 2,
            kind: 'clarification',
            strategy: 'clarification_required',
            rationale: typeof obj.rationale === 'string' ? obj.rationale.trim() : '',
            questions: obj.questions.map(q => q.trim()),
            steps: [],
        };
    }

    check(obj.kind === 'plan', '未知的规划回复类型。');
    check(VALID_STRATEGIES.has(obj.strategy) && obj.strategy !== 'clarification_required', '无效的协作策略。');
    check(typeof obj.rationale === 'string' && obj.rationale.trim().length > 0, '规划方案必须提供可读的拆分理由 rationale。');
    check(Array.isArray(obj.steps) && obj.steps.length >= 1 && obj.steps.length <= 8, '派工方案需要包含 1 到 8 张工单。');
    if (obj.strategy === 'single_owner' || obj.strategy === 'contract_first') {
        check(obj.steps.length === 1, obj.strategy + ' 策略本批次只能包含 1 张工单。');
    }

    const byId = new Map();
    const steps = obj.steps.map((step, index) => {
        const id = 'D' + (index + 1);
        check(step && typeof step === 'object' && !Array.isArray(step) && step.id === id,
            '工单必须按 D1、D2 顺序编号。');
        check(step.nodeId === undefined, '模型不得自行指定 nodeId。');
        check(Object.keys(step).every(k => ['id','memberId','groupId','goal','acceptance','reason','after',
            'deliverable','inputs','exports','verifier','humanGate'].includes(k)), id + ' 含未知工单字段。');
        check([step.goal, step.acceptance, step.reason].every((s, i) => typeof s === 'string' && s.isWellFormed() &&
            !s.includes('\0') && Buffer.byteLength(s) <= (i === 2 ? 512 : 1024)), id + ' 的工单文字无效或过长。');
        check(roster.some(seat => seat.memberId === step.memberId && seat.groupId === step.groupId),
            id + ' 的承接岗位不在当前授权范围。');
        check(typeof step.goal === 'string' && step.goal.trim().length > 0, id + ' 缺少目标。');
        check(typeof step.acceptance === 'string' && step.acceptance.trim().length > 0, id + ' 缺少验收条件。');
        check(typeof step.reason === 'string' && step.reason.trim().length > 0, id + ' 缺少选人理由。');
        check(Array.isArray(step.after) && new Set(step.after).size === step.after.length &&
            step.after.every(dep => byId.has(dep)), id + ' 仅可依赖前面已列出的不同工单。');

        const normalized = {
            id,
            memberId: step.memberId,
            groupId: step.groupId,
            goal: step.goal.trim(),
            acceptance: step.acceptance.trim(),
            reason: step.reason.trim(),
            after: [...step.after],
        };

        if (step.deliverable !== undefined) {
            const d = step.deliverable;
            check(d && typeof d === 'object' && typeof d.kind === 'string' && typeof d.schema === 'string' &&
                Array.isArray(d.fields) && d.fields.every(f => typeof f === 'string' && f.trim()),
            id + ' 的 deliverable 声明无效。');
            check(d.kind.trim() && d.schema.trim() && new Set(d.fields).size === d.fields.length &&
                (d.kind === 'text' || d.fields.length), id + ' 缺少有效的交付结构。');
            normalized.deliverable = { kind: d.kind, schema: d.schema, fields: [...d.fields] };
        }

        if (step.exports !== undefined) {
            check(normalized.deliverable && Array.isArray(step.exports) &&
                new Set(step.exports.map(e => e?.to)).size === step.exports.length, id + ' 缺少交付结构或转交对象重复。');
            normalized.exports = step.exports.map(exp => {
                check(exp && typeof exp === 'object' && typeof exp.to === 'string' &&
                    Array.isArray(exp.fields) && exp.fields.every(f => typeof f === 'string'),
                id + ' 的 exports 项无效。');
                if (normalized.deliverable) {
                    const declared = new Set(normalized.deliverable.fields);
                    check(exp.fields.every(f => declared.has(f)),
                        id + ' 的 exports 包含未在 deliverable 中声明的字段。');
                }
                return { to: exp.to, fields: [...exp.fields] };
            });
        }

        check(!step.after.length || Array.isArray(step.inputs), id + ' 缺少交接声明，纯顺序依赖请明确填写 inputs: []。');
        if (step.inputs !== undefined) {
            check(Array.isArray(step.inputs) && new Set(step.inputs.map(e => e?.from)).size === step.inputs.length,
                id + ' 的输入必须逐个来源声明。');
            normalized.inputs = step.inputs.map(inp => {
                check(inp && typeof inp === 'object' && typeof inp.from === 'string' &&
                    typeof inp.schema === 'string' && Array.isArray(inp.fields) && inp.fields.length > 0,
                id + ' 的 inputs 项无效。');
                check(normalized.after.includes(inp.from), id + ' 的输入来源 ' + inp.from + ' 未列入 after 依赖。');
                const upstream = byId.get(inp.from);
                check(upstream.deliverable && upstream.exports && inp.fields.every(f => typeof f === 'string' && f.trim()) &&
                    new Set(inp.fields).size === inp.fields.length, id + ' 缺少上游交付声明或转交授权。');
                if (upstream.deliverable) {
                    check(upstream.deliverable.schema === inp.schema,
                        id + ' 期望输入类型 ' + inp.schema + ' 与上游 ' + inp.from + ' 声明的 ' + upstream.deliverable.schema + ' 不符。');
                    const declared = new Set(upstream.deliverable.fields);
                    for (const field of inp.fields) {
                        check(declared.has(field), id + ' 所需字段 ' + field + ' 未由上游 ' + inp.from + ' 声明交付。');
                    }
                }
                if (upstream.exports) {
                    const grant = upstream.exports.find(e => e.to === id);
                    check(grant, id + ' 未获上游 ' + inp.from + ' 的转交授权。');
                    const allowed = new Set(grant.fields);
                    for (const field of inp.fields) {
                        check(allowed.has(field), id + ' 所需字段 ' + field + ' 未获上游 ' + inp.from + ' 转交授权。');
                    }
                }
                return { from: inp.from, schema: inp.schema, fields: [...inp.fields] };
            });
        }

        if (step.verifier !== undefined) {
            const v = step.verifier;
            check(v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim().length > 0,
                id + ' 的 verifier 声明无效。');
            const ver = v.version ?? '1';
            check(typeof ver === 'string' && (v.id !== 'human' || ver === '1') &&
                Object.keys(v).every(k => ['id','version'].includes(k)), id + ' 验收器版本或参数无效。');
            const entry = v.id === 'human' ? null : verifierRegistry?.lookup(v.id, ver);
            check(v.id === 'human' || entry, id + ' 引用了未注册的验收器或无权使用 ' + v.id + '@' + ver + '。');
            normalized.verifier = { id: v.id, version: ver,
                ...(entry?.hash && { hash: entry.hash, runs: entry.runs }) };
        }
        check(step.humanGate === undefined || typeof step.humanGate === 'boolean', id + ' 人工验收设置无效。');
        if (step.humanGate || requiresReview(normalized)) normalized.humanGate = true;

        byId.set(id, normalized);
        return normalized;
    });

    for (const step of steps) for (const grant of step.exports ?? []) {
        check(byId.get(grant.to)?.after.includes(step.id), step.id + ' 的授权对象必须是实际下游。');
    }
    if (obj.sharedContract !== undefined) check(typeof obj.sharedContract?.content === 'string' &&
        obj.sharedContract.content.trim() && Buffer.byteLength(obj.sharedContract.content) <= 16384 &&
        !obj.sharedContract.content.includes('\0'), '公共契约为空或过长。');
    const contract = obj.sharedContract !== undefined ? {
        id: obj.sharedContract.id ?? 'contract-1',
        version: String(obj.sharedContract.version ?? '1'),
        content: String(obj.sharedContract.content ?? ''),
        digest: createHash('sha256').update(String(obj.sharedContract.content ?? '')).digest('hex'),
    } : undefined;

    if (approvedContract && contract) check(contractDigest(contract) === contractDigest(approvedContract), '已冻结契约发生变化。');
    if (obj.strategy === 'parallel_contract') check(approvedContract && steps.length >= 2 &&
        steps.filter(s => !s.after.length).length >= 2, '并行协作必须先确认公共契约和独立分支。');
    if (obj.strategy === 'contract_first') check(!approvedContract && !contract, '契约已确定或尚未完成起草。');
    return {
        schemaVersion: 2,
        kind: 'plan',
        strategy: obj.strategy,
        rationale: obj.rationale.trim(),
        ...((approvedContract || contract) && { sharedContract: approvedContract ?? contract }),
        steps,
    };
}

// Compute the exact transitive impact set for partial rework or single-node rollback.
// Returns { rerunIds, reusedIds } where unaffected verified nodes are reused without model calls.
export function computeReworkScope({ steps, targetIds, priorSteps = [], contractChanged = false }) {
    const stepById = new Map(steps.map(s => [s.id, s]));
    check(Array.isArray(targetIds) && new Set(targetIds).size === targetIds.length &&
        targetIds.every(id => stepById.has(id)), '返工目标必须是当前方案中的不同工单。');
    const priorByNodeId = new Map(priorSteps.filter(s => s.nodeId).map(s => [s.nodeId, s]));
    const invalidated = new Set(targetIds);

    // Any node lacking a valid verified prior artifact or whose inputs/contract changed is invalidated.
    for (const step of steps) {
        if (contractChanged) {
            invalidated.add(step.id);
            continue;
        }
        const prior = step.nodeId ? priorByNodeId.get(step.nodeId) : undefined;
        const verified = prior?.verification?.status === 'passed';
        const reusable = prior &&
            prior.status === 'succeeded' &&
            verified &&
            prior.memberId === step.memberId &&
            prior.engine === step.engine &&
            prior.goal === step.goal &&
            prior.acceptance === step.acceptance &&
            ['groupId','after','inputs','exports','deliverable','model','instructions','nativeTeam','delegation','profileId',
                'humanGate','configDigest','inputDigest','contextRevision'].every(k => JSON.stringify(prior[k]) === JSON.stringify(step[k])) &&
            JSON.stringify(prior.verifier ?? null) === JSON.stringify(step.verifier ?? null) &&
            typeof prior.result === 'string' && prior.result.length > 0;
        if (!reusable) {
            invalidated.add(step.id);
        }
    }

    // Propagate invalidation transitively along outgoing dependency edges.
    let changed = true;
    while (changed) {
        changed = false;
        for (const step of steps) {
            if (invalidated.has(step.id)) continue;
            const prior = priorByNodeId.get(step.nodeId);
            if ([...step.after, ...(prior?.after ?? [])].some(depId => invalidated.has(depId))) {
                invalidated.add(step.id);
                changed = true;
            }
        }
    }

    const rerunIds = [];
    const reusedIds = [];
    for (const step of steps) {
        if (invalidated.has(step.id)) rerunIds.push(step.id);
        else reusedIds.push(step.id);
    }
    return { rerunIds, reusedIds };
}

// Filter upstream structured payload to only fields authorized for the receiver.
export function filterHandoffPayload(upstreamResult, allowedFields) {
    let parsed;
    try { parsed = typeof upstreamResult === 'string' ? JSON.parse(upstreamResult) : upstreamResult; }
    catch { throw new RequestError('上游交付不是有效的结构化对象，无法按字段转交。'); }
    check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '上游交付必须为 JSON 对象。');
    const filtered = {};
    for (const field of allowedFields) {
        check(Object.hasOwn(parsed, field), '上游交付缺少获准字段: ' + field);
        Object.defineProperty(filtered, field, { value: parsed[field], enumerable: true });
    }
    return filtered;
}

// Compute contract digest so even same-version content changes invalidate stale approvals.
export function contractDigest(contract) {
    if (!contract) return '';
    return createHash('sha256').update(JSON.stringify([
        contract.id ?? '',
        contract.version ?? '',
        contract.content ?? '',
    ])).digest('hex');
}
