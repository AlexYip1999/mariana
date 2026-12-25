import { randomUUID } from 'node:crypto';
import { RequestError } from './native.mjs';
import { configuration } from './delivery.mjs';
import { buildRoster, declareHandoffs } from './planner.mjs';

const check = (ok, message) => { if (!ok) throw new RequestError(message); };
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const activeVersion = (project, groupId, name) => project.workflows?.find(flow =>
    flow.active && flow.groupId === groupId && flow.name === name);

export function available(project, flow) {
    if (!flow || !project.intelligent || !project.groups.some(group => group.id === flow.groupId)) return false;
    const roster = buildRoster(project, flow.groupId);
    return flow.steps.every(step => {
        const member = project.members.find(item => item.id === step.memberId);
        return member && member.name === step.name && configuration(member) === step.configDigest &&
            roster.some(seat => seat.memberId === member.id && seat.groupId === step.groupId);
    });
}

export function workflowCurrent(project, task) {
    return task.workflow.sources.every(source => {
        const flow = activeVersion(project, task.groupId, source.name);
        return flow?.id === source.id && flow.activation === source.activation && available(project, flow);
    });
}

export function canLearn(task) {
    if (task.mode !== 'auto' || task.schemaVersion !== 2 || task.stage !== 'done' || !task.planId ||
        task.detached || task.nextId || task.sharedContract || !task.steps.length) return false;
    const expected = declareHandoffs(task.steps.map(({id, after}) => ({id, after})));
    return task.steps.every((step, index) => step.status === 'succeeded' && step.humanGate &&
        step.verification?.reviewer === 'local-user' && !step.delegation && !step.nativeTeam &&
        (!step.verifier || step.verifier.id === 'human') &&
        same(step.deliverable, expected[index].deliverable) &&
        same(step.inputs ?? [], expected[index].inputs ?? []) &&
        same(step.exports ?? [], expected[index].exports ?? []));
}

export function saveWorkflow(project, task, input, text) {
    check(project.intelligent && input.confirm === true && canLearn(task) && task.revision === input.revision,
        '只能从当前已验收的标准 V2 工单保存工作流，不能忽略专用契约、验收器或子团队。');
    const flows = project.workflows ??= [];
    check(flows.length < 64 && !flows.some(flow => flow.sourceTaskId === task.id),
        '该任务已经保存，或项目已达到 64 个工作流版本上限。');
    const name = text(input.name, '工作流名称', 96);
    const earlier = flows.filter(flow => flow.groupId === task.groupId && flow.name === name);
    const current = activeVersion(project, task.groupId, name);
    check((current?.id ?? null) === input.currentId, '工作流版本已变化，请刷新后再保存。');
    check(Array.isArray(input.tags) && input.tags.length <= 8, '最多填写 8 个匹配词。');
    const tags = [...new Set(input.tags.map(tag => text(tag, '匹配词', 64)))];
    check(Array.isArray(input.modules) && input.modules.length === task.steps.length, '请逐岗确认模块和经验。');
    const steps = task.steps.map((step, index) => {
        const entry = input.modules[index];
        check(entry?.id === step.id, '工单顺序已变化。');
        return {
            id: step.id, groupId: step.groupId, memberId: step.memberId, name: step.name,
            configDigest: step.configDigest, after: [...step.after],
            module: text(entry.module, '模块名称', 96),
            goal: text(entry.goal, '通用分工', 1024),
            acceptance: text(entry.acceptance, '验收要求', 1024),
            lesson: text(entry.lesson ?? '', '岗位经验', 1024, true),
        };
    });
    const flow = {
        id: randomUUID(), name, groupId: task.groupId, tags, steps, sourceTaskId: task.id,
        parents: task.workflow?.sources.map(source => source.id) ?? [], createdAt: new Date().toISOString(),
        version: earlier.length + 1, active: true, activation: randomUUID(),
    };
    check(available(project, flow), '岗位或绑定资料已变化，请重新验证后保存。');
    if (current) current.active = false;
    flows.unshift(flow);
    return flow.id;
}

export function changeWorkflow(project, input) {
    const flow = project.workflows?.find(item => item.id === input.workflowId && item.groupId === input.groupId);
    check(flow && project.intelligent && input.confirm === true && typeof input.active === 'boolean',
        '请确认要启用或停用的工作流。');
    const current = activeVersion(project, flow.groupId, flow.name);
    check((current?.id ?? null) === input.currentId && flow.active !== input.active, '工作流版本已变化，请刷新。');
    if (input.active) check(available(project, flow), '原岗位或配置已变化，请重新验证。');
    if (current) current.active = false;
    flow.active = input.active;
    flow.activation = randomUUID();
}

export function instantiate(project, groupId, choice) {
    check(project.intelligent && choice && ['reuse','derive','compose'].includes(choice.mode),
        '请启用智能派工试点并选择工作流。');
    const sources = new Map();
    const get = id => {
        const flow = project.workflows?.find(item => item.id === id && item.groupId === groupId);
        check(flow?.active && available(project, flow), '工作流已停用、岗位配置已变化或不在当前项目与工作组。');
        sources.set(id, { id, name: flow.name, version: flow.version, activation: flow.activation });
        return flow;
    };
    let nodes;
    if (choice.mode === 'compose') {
        nodes = choice.nodes;
        check(Array.isArray(nodes) && nodes.length > 0 && nodes.length <= 8, '重编排需要 1 至 8 个模块。');
    } else {
        const flow = get(choice.id);
        check(choice.nodes === undefined && (choice.mode === 'reuse' ? choice.goals === undefined :
            Array.isArray(choice.goals) && choice.goals.length === flow.steps.length), '派生时请逐项核对分工。');
        nodes = flow.steps.map((step, index) => ({ workflowId: flow.id, stepId: step.id,
            after: step.after, goal: choice.goals?.[index] }));
    }
    const orders = nodes.map((node, index) => {
        const flow = get(node?.workflowId);
        const step = flow.steps.find(item => item.id === node.stepId);
        check(step && Array.isArray(node.after) && new Set(node.after).size === node.after.length &&
            node.after.every(dep => typeof dep === 'string' && /^D[1-8]$/.test(dep) && Number(dep.slice(1)) <= index),
            '模块不存在或前置依赖无效，只能依赖已排列的模块。');
        const goal = node.goal ?? step.goal;
        check(typeof goal === 'string' && goal.isWellFormed() && !goal.includes('\0') && goal.trim() &&
            Buffer.byteLength(goal) <= 1024, '通用分工不能为空或超过 1024 字节。');
        return {
            id: 'D' + (index + 1), memberId: step.memberId, groupId: step.groupId, after: [...node.after],
            module: step.module, goal: goal.trim(), acceptance: step.acceptance,
            reason: flow.name + ' v' + flow.version + ' · ' + step.module,
            ...(choice.includeLessons === true && step.lesson && { lesson: step.lesson }),
        };
    });
    return { workflow: { mode: choice.mode, sources: [...sources.values()] }, orders: declareHandoffs(orders) };
}
