import { createHash } from 'node:crypto';
import { nativeMode, RequestError } from './native.mjs';

const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,127}$/;
const engines = ['offline', 'codex', 'claude-code', 'dsh'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
function check(valid, message = '子团队资料或执行记录无效。') {
    if (!valid) throw new RequestError(message);
}

export function profileOptions({ model = '', subteam = [], nativeTeam, engine, autonomous = false }) {
    check(typeof model === 'string' && (!model || (modelId.test(model) && engine !== 'offline')),
        '请选择有效的模型 ID，离线模拟不能指定模型。');
    check(Array.isArray(subteam) && subteam.length <= 4 && subteam.every(id => typeof id === 'string' && id),
        '每名 Agent 最多配置 4 名直属成员，请选择已保存的档案。');
    check(!nativeTeam || !subteam.length, '原生双子和自定义子团队不能同时启用。');
    check(typeof autonomous === 'boolean' && (!autonomous || subteam.length), '自主派工需要至少一名直属成员。');
    return { ...(model && { model }), ...(subteam.length && { subteam: [...subteam] }),
        ...(autonomous && { autonomous }) };
}

// Validate every root, not just the edited node. A leaf may serve several
// independent supervisors, and editing it can invalidate any of their trees.
export function describe(root, records) {
    if (!root.subteam) return { revision: digest(root) };
    const members = [], descendants = [];
    const seen = new Set([root.id]);
    function visit(parent, depth) {
        for (const agentId of parent.subteam ?? []) {
            const child = records.get(agentId);
            check(child, '子团队引用的 Agent 不存在，请先保存档案或解除上级引用。');
            check(!seen.has(agentId), '同一子团队中不能循环或重复引用 Agent。');
            check(depth <= 2 && members.length < 8, '每个 Agent 最多有两层下级、共 8 名成员。');
            check(!child.nativeTeam, '自定义子团队的成员不能同时启用原生双子协作。');
            check((root.engine === 'offline') === (child.engine === 'offline'), '离线和外部 Agent 不能在同一子团队中混用。');
            seen.add(agentId);
            descendants.push(child);
            const { name, engine, model } = child;
            members.push({ agentId, name, engine, ...(model && { model }), depth,
                ...(parent.autonomous && { skills: [...child.skills] }), ...(child.autonomous && { autonomous: true }) });
            visit(child, depth + 1);
        }
    }
    visit(root, 1);
    const revision = digest([root, ...descendants]);
    return { revision, delegation: { revision, members, ...(root.autonomous && { autonomous: true }) } };
}

// Safe to persist on an approved step or assistant message. Instructions,
// private resources and raw child reports never become part of the snapshot.
export function executionMode({ nativeTeam, model, delegation }) {
    return { ...nativeMode({ nativeTeam }), ...(model && { model }), ...(delegation && { delegation }) };
}

export function confirmDelegation(capabilities, input, targets) {
    if (targets.some(t => t.model || t.delegation)) {
        check(capabilities.subteams === true, '当前宿主不支持指定模型或子团队，请更新宿主。');
    }
    const adaptive = targets.filter(t => hasAutonomy(t.delegation));
    if (adaptive.length) check(capabilities.autonomous === true, '当前宿主不支持自主派工，请更新宿主。');
    if (adaptive.some(t => t.engine !== 'offline')) {
        check(input.confirmAutonomous === true, '请确认自主派工、复审和一次退回重做可能产生的费用。');
    } else check(input.confirmAutonomous !== true, '自主派工配置已变化，请刷新后再确认。');
    const external = targets.some(t => t.delegation && t.engine !== 'offline');
    check(!external || input.confirmDelegation === true, '请先确认向子团队派工、发送本次任务和额外模型费用。');
    check(external || input.confirmDelegation !== true, '子团队配置已变化，请刷新后再确认。');
    if (external && input.includeContext === true) {
        check(typeof input.contextRevision === 'string', '请先确认子团队的技能和记忆。');
    }
}

// Reconstruct private endpoints only from the server's validated profiles.
// The public pre-order snapshot specifies the shape, never custom prompts.
export function expandTeams(targets, profiles) {
    for (const target of targets) {
        if (!target.delegation) continue;
        const roots = [];
        if (target.delegation.autonomous) target.autonomous = true;
        for (const { agentId, depth, skills, autonomous } of target.delegation.members) {
            const { engine, name, instructions, model } = profiles.get(agentId);
            const member = { agentId, name, engine, instructions, ...(model && { model }),
                ...(skills && { skills }), ...(autonomous && { autonomous }) };
            if (depth === 1) roots.push(member);
            else (roots.at(-1).subteam ??= []).push(member);
        }
        delete target.delegation;
        target.subteam = roots;
    }
}

export function hasAutonomy(delegation) {
    return !!(delegation?.autonomous || delegation?.members.some(member => member.autonomous));
}

const traceText = value => typeof value === 'string' && value.isWellFormed() && value.trim() &&
    !value.includes('\0') && Buffer.byteLength(value) <= 512;

function assignments(jobs, children) {
    check(Array.isArray(jobs) && jobs.length <= children.length);
    const chosen = new Set(), redo = new Set();
    let returned = false;
    for (const job of jobs) {
        check(job && children.includes(job.agentId) && !chosen.has(job.agentId) && traceText(job.goal));
        check(Array.isArray(job.after) && job.after.every(id => chosen.has(id)) &&
            new Set(job.after).size === job.after.length);
        if (job.feedback !== undefined) {
            check(!returned && traceText(job.feedback));
            returned = true;
            redo.add(job.agentId);
        }
        if (job.after.some(id => redo.has(id))) redo.add(job.agentId);
        check(job.attempts === (redo.has(job.agentId) ? 2 : 1));
        check(Object.keys(job).every(k => ['agentId', 'goal', 'after', 'attempts', 'feedback'].includes(k)));
        chosen.add(job.agentId);
    }
    return chosen;
}

// Validate the exact selected subtree against the approved roster. Decisions
// come only from the host, never from the content of a model's final answer.
export function verifiedDelegates(delegation, receipt) {
    const ids = receipt?.delegated;
    const coordination = receipt?.coordination;
    const dynamic = hasAutonomy(delegation);
    const decisions = new Map();
    if (dynamic) {
        check(coordination && Object.keys(coordination).length === 1 && Array.isArray(coordination.decisions) &&
            coordination.decisions.length > 0 && coordination.decisions.length <= 5, '缺少自主派工记录，本次交付未采纳。');
        for (const decision of coordination.decisions) {
            check(decision && Object.keys(decision).length === 2 && typeof decision.owner === 'string' &&
                !decisions.has(decision.owner));
            decisions.set(decision.owner, decision.jobs);
        }
    } else check(coordination === undefined);
    const children = new Map([['', []]]);
    let parent;
    for (const member of delegation.members) {
        const owner = member.depth === 1 ? '' : parent;
        children.get(owner).push(member);
        children.set(member.agentId, []);
        if (member.depth === 1) parent = member.agentId;
    }
    const delegated = [];
    function visit(owner, autonomous) {
        const roster = children.get(owner);
        if (autonomous) check(roster.length > 0 && decisions.has(owner));
        const selected = autonomous ? assignments(decisions.get(owner), roster.map(m => m.agentId)) : null;
        if (autonomous) decisions.delete(owner);
        for (const child of roster) {
            if (selected && !selected.has(child.agentId)) continue;
            visit(child.agentId, child.autonomous);
            delegated.push(child.agentId);
        }
    }
    visit('', delegation.autonomous);
    check(!decisions.size && Array.isArray(ids) && ids.length === delegated.length && delegated.every((id, i) => id === ids[i]),
        '子团队完成记录不匹配，本次交付未采纳。');
    return { delegated, ...(dynamic && { coordination }) };
}

export function checkRecord(row, succeeded) {
    if (row.model !== undefined) check(typeof row.model === 'string' && modelId.test(row.model));
    if (!row.delegation) return check(row.delegated === undefined && row.coordination === undefined);
    check(row.delegation.autonomous === undefined || row.delegation.autonomous === true);
    const { revision, members } = row.delegation;
    check(!row.nativeTeam && typeof revision === 'string' && /^[\w-]{43}$/.test(revision) &&
        Array.isArray(members) && members.length && members.length <= 8 && members[0]?.depth === 1);
    const ids = new Set();
    let direct = 0, nested = 0;
    for (const item of members) {
        check(item && [1, 2].includes(item.depth) && typeof item.name === 'string' && engines.includes(item.engine) &&
            typeof item.agentId === 'string' && item.agentId && !ids.has(item.agentId) &&
            (item.model === undefined || (typeof item.model === 'string' && modelId.test(item.model))));
        if (item.depth === 1) { check(++direct <= 4); nested = 0; }
        else check(++nested <= 4);
        check(item.autonomous === undefined || (item.autonomous === true && item.depth === 1));
        check(item.skills === undefined || (Array.isArray(item.skills) && item.skills.length <= 12 &&
            item.skills.every(tag => typeof tag === 'string' && Buffer.byteLength(tag) <= 96)));
        ids.add(item.agentId);
    }
    if (succeeded) verifiedDelegates(row.delegation, row);
    else check(row.delegated === undefined && row.coordination === undefined);
}
