import { createHash, randomUUID } from 'node:crypto';
import { childrenOf, confirmNative, engineError, RequestError } from './native.mjs';
import { confirmDelegation, executionMode, expandTeams, verifiedDelegates } from './subteams.mjs';
import { attachMemberContext, memberIdentity } from './resources.mjs';
import { buildRoster, makePrompt, parsePlan, planLocal, plannerRevision } from './planner.mjs';

const stamp = () => new Date().toISOString();
const busyMessage = 'team already running or four active teams reached';
const statusLabels = {
    running: '接单执行', succeeded: '已交付', failed: '执行失败', rejected: '拒绝交付', cancelled: '已取消',
};
function check(ok, message = '自动派工数据格式无效。') {
    if (!ok) throw new RequestError(message);
}
function record(task, type, text) {
    task.events.push({ type, text, at: stamp() });
}

export function interrupt(task, message) {
    task.stage = 'failed';
    task.error = message;
    for (const step of task.steps) {
        if (step.status === 'running') step.status = 'failed';
        if (step.status === 'pending') step.status = 'cancelled';
    }
    record(task, 'failed', message);
}

// Every edge refers to an approved seat and a previous order, never a globally
// addressable agent. Hash the actual payload, including role instructions.
function batch(project, task) {
    const roster = buildRoster(project, task.groupId);
    check(task.steps.length >= 1 && task.steps.length <= 8);
    const assignments = [];
    const steps = task.steps.map((step, i) => {
        const seat = roster.find(m => m.memberId === step.memberId && m.groupId === step.groupId);
        check(seat && seat.name === step.name && seat.engine === step.engine, '岗位已变化，请重新拟单。');
        check(step.id === 'D' + (i + 1) && Array.isArray(step.after) && new Set(step.after).size === step.after.length &&
            step.after.every(id => task.steps.slice(0, i).some(prev => prev.id === id)));
        const { id, memberId, name, engine, goal, acceptance, after } = step;
        const member = project.members.find(m => m.id === memberId);
        // A skill declaration is part of the grounds for approving this seat.
        // Do not send it to the worker, or invalidate unrelated assignments.
        assignments.push([step.groupId, step.reason, seat.skills]);
        return { id, memberId, name, engine, instructions: seat.instructions, goal, acceptance, after, ...executionMode(member) };
    });
    const revision = createHash('sha256').update(JSON.stringify([
        project.id, task.id, task.groupId, task.text, task.feedback, steps,
        assignments,
    ])).digest('hex');
    return { revision, steps };
}

// This is a view of the current roster. Never persist it on the proposal
// or use it instead of checking the revision again at dispatch time.
export function staleProposal(project, task) {
    return task.mode === 'auto' && task.stage === 'pending' && batch(project, task).revision !== task.revision;
}

function propose(project, task, orders) {
    task.steps = orders.map(order => {
        const member = project.members.find(m => m.id === order.memberId);
        check(member);
        return { ...order, profileId: memberIdentity(project.id, member), name: member.name,
            engine: member.engine, ...executionMode(member), status: 'pending', result: '' };
    });
    task.revision = batch(project, task).revision;
    task.stage = 'pending';
    record(task, 'planned', task.planner.name + ' 提交了 ' + orders.length + ' 张工单，等待批准。');
}

export function restoreAutomatic(project, task) {
    check(task.planner && typeof task.planner.name === 'string' && Array.isArray(task.events) && task.events.length <= 64);
    check(task.events.every(event => typeof event?.type === 'string' && typeof event.text === 'string' && typeof event.at === 'string'));
    check(task.steps.every(s => ['goal', 'reason', 'acceptance', 'result'].every(k => typeof s[k] === 'string') &&
        ['pending', 'running', 'succeeded', 'failed', 'cancelled', 'rejected'].includes(s.status)));
    if (task.detached) {
        check(task.steps.every((s, i) => s.id === 'D' + (i + 1) && project.groups.some(g => g.id === s.groupId) &&
            Array.isArray(s.after) && new Set(s.after).size === s.after.length &&
            s.after.every(id => task.steps.slice(0, i).some(other => other.id === id))));
    } else if (task.steps.length) batch(project, task);
    else check(['planning', 'failed', 'withdrawn'].includes(task.stage));
    if (task.stage === 'planning' || task.stage === 'running') {
        interrupt(task, '本地服务重启，执行中断。为避免重复派工，未自动重试。');
        return true;
    }
    return false;
}

function acceptProposal(task, project, run, state) {
    const order = state.tasks.find(t => t.id === task.id);
    check(order);
    if (order.stage === 'running' || order.stage === 'waiting') return;
    if (order.stage === 'withdrawn') {
        task.stage = 'withdrawn';
        record(task, 'withdrawn', '已停止拟单。');
    } else if (order.stage === 'done') {
        // Only structured suggestions may cross the planner-to-executor boundary.
        const orders = parsePlan(order.result, run.roster);
        for (const step of orders) {
            const offered = run.roster.find(s => s.memberId === step.memberId && s.groupId === step.groupId);
            const current = project.members.find(m => m.id === step.memberId);
            check(current && JSON.stringify(current.skills) === JSON.stringify(offered.skills),
                '拟单期间承接岗位能力已变化，请重新拟单。');
        }
        propose(project, task, orders);
    } else {
        interrupt(task, engineError(order.history?.at(-1)?.code) ?? '助理未能生成方案，请检查引擎或调整目标后重新拟单。');
    }
}

function summaryOf(step) {
    if (!step.delegated.length) return ' · 主管自行完成';
    const revised = step.coordination?.decisions.flatMap(d => d.jobs).filter(job => job.attempts === 2).length;
    return ' · 子团队 ' + step.delegated.length + ' 人已完成' + (revised ? '，其中 ' + revised + ' 人重做后通过' : '');
}

function feedback(task, state) {
    check(state.steps.length === task.steps.length && ['running', 'withdrawn', 'failed', 'rejected', 'done'].includes(state.stage));
    for (const [i, row] of state.steps.entries()) {
        const step = task.steps[i];
        check(row.id === step.id && (row.status === 'pending' || Object.hasOwn(statusLabels, row.status)));
        if (step.nativeTeam && row.status === 'succeeded') step.children = childrenOf(row.nativeTeam);
        if (step.delegation && row.status === 'succeeded') Object.assign(step, verifiedDelegates(step.delegation, row));
        step.status = row.status;
        step.result = row.result ?? '';
        if (row.error) step.error = engineError(row.code) ?? row.error;
    }
    // Replay the native transition log, including work that started and ended
    // between two reads. Polling never advances the dependency graph.
    for (const item of state.events.slice(task.history.length)) {
        const step = task.steps.find(s => s.id === item.id);
        check(step && Object.hasOwn(statusLabels, item.status));
        task.history.push({ id: step.id, target: step.memberId, status: item.status });
        record(task, item.status === 'running' ? 'started' : item.status,
            step.id + ' · ' + step.name + ' ' + statusLabels[item.status] +
                (item.status === 'succeeded' && step.children ? ' · 已核实 2 个原生子 Agent 完成' : '') +
                (item.status === 'succeeded' && step.delegated ? summaryOf(step) : ''));
    }
    if (state.stage === 'running') return;
    if (state.stage === 'done') {
        check(task.steps.every(s => s.status === 'succeeded' && s.result));
        const used = new Set(task.steps.flatMap(s => s.after));
        const final = task.steps.filter(s => !used.has(s.id));
        task.result = final.map(s => s.id + ' · ' + s.name + '\n' + s.result).join('\n\n');
        task.stage = 'review';
        record(task, 'review', task.planner.name + ' 收到全部 ' + task.steps.length + ' 张工单的交付，等待你验收。');
    } else if (state.stage === 'withdrawn') {
        task.stage = 'withdrawn';
        record(task, 'withdrawn', '已撤回未完成的工单。');
    } else {
        task.stage = state.stage;
        const issue = state.steps.find(step => engineError(step.code));
        const declined = state.steps.find(step => step.status === 'rejected');
        task.error = issue ? issue.id + ' · ' + engineError(issue.code) : declined ?
            declined.id + ' 已拒绝交付，请展开工单查看原因。' : '未完成全部交付，请检查各工单的执行结果。';
        record(task, state.stage, task.error);
    }
}

export function createDispatch({ host, capabilities, runs, save, resources, profiles, progress }) {
    async function refresh(project, task, cancel = false) {
        const run = runs.get(task.id);
        check(run);
        const op = (run.batch ? 'batch.' : '') + (cancel ? 'cancel' : 'status');
        try {
            const state = await host.call({ op, id: run.id, task: task.id }).catch(error => {
                if (cancel) return host.call({ op: run.batch ? 'batch.status' : 'status', id: run.id });
                throw error;
            });
            if (run.batch) feedback(task, state);
            else acceptProposal(task, project, run, state);
        } catch (error) {
            interrupt(task, run.batch ? '派工会话中断，未自动重试。' :
                error instanceof RequestError ? error.message : '拟单失败，请检查引擎和方案格式。');
        }
        if (run.batch) progress?.capture(run.id, task.steps);
    }

    async function settle(task) {
        const run = runs.get(task.id);
        if (!run || ['running', 'planning'].includes(task.stage)) return;
        progress?.end(run.id);
        try { await host.call({ op: run.batch ? 'batch.stop' : 'stop', id: run.id }); }
        catch { /* The host may have already exited. Never restart external work. */ }
        runs.delete(task.id);
    }

    async function startPlan(next, project, group, text, input, parent, feedbackText, creationId) {
        const roster = buildRoster(project, group.id);
        check(roster.length, '请先为当前组或下属组添加岗位。');
        const lead = project.members.find(m => m.id === group.leadId);
        // Check before changing a parent, reading private resources or reserving
        // a native session. Rework and revision use the original task's branch.
        if (lead && lead.engine !== 'offline') {
            check(capabilities.acp, '当前构建未启用外部引擎。');
            check(input.confirmPlanner === true && input.plannerId === lead.id, '请先确认向当前外部助理发送任务和岗位目录。');
            check(input.plannerModel === lead.model, '助理模型已变化，请重新确认拟单。');
            check(input.plannerRevision === plannerRevision(project, group, lead, roster),
                '助理配置或岗位目录已变化，请核对后重新确认拟单。');
            if (lead.model) check(capabilities.subteams, '当前宿主不支持为助理选择模型。');
        } else {
            check(input.confirmPlanner !== true && input.plannerRevision === undefined,
                '拟单负责人已变化，请核对后重新拟单。');
        }
        const task = {
            id: creationId ?? randomUUID(), mode: 'auto', groupId: group.id, text, createdAt: stamp(),
            stage: 'planning', result: '', history: [], events: [], steps: [], revision: '',
            planner: { name: lead?.name ?? '本地助理', engine: lead?.engine ?? 'offline',
                ...(lead?.model && { model: lead.model }) },
        };
        // This is a display link only. Never include chat context in a plan or batch.
        const conversationId = parent ? parent.conversationId : input.conversationId;
        if (conversationId !== undefined) task.conversationId = conversationId;
        if (lead) task.leadName = lead.name;
        if (parent) {
            task.parentId = parent.id;
            task.feedback = feedbackText;
            parent.nextId = task.id;
            parent.reviewNote = feedbackText;
            const rework = parent.stage === 'review';
            if (rework) parent.stage = 'rejected';
            else if (parent.stage === 'pending') {
                parent.stage = 'withdrawn';
                for (const step of parent.steps) step.status = 'cancelled';
            }
            record(parent, rework ? 'rework' : 'revised', '重新拟单 · ' + feedbackText);
        }
        project.tasks.unshift(task);
        const options = { text, roster, leadId: lead?.id, feedback: feedbackText, prior: parent?.detached ? undefined : parent?.steps };
        record(task, 'planning', task.planner.name + (task.planner.engine === 'offline' ?
            ' 按目标、岗位能力和组织范围匹配成员。' : ' 正在分析目标和岗位目录。'));
        if (task.planner.engine === 'offline') {
            propose(project, task, planLocal(options));
            await save(next);
            return task;
        }
        const id = 'planner-' + randomUUID();
        const definition = { id, name: project.name, steps: [{
            name: 'plan', role: 'planner', action: 'plan', decision: 'proposed',
            members: [{ id: lead.id, label: lead.name, engine: lead.engine, ...(lead.model && { model: lead.model }),
                instructions: makePrompt(options) }],
        }] };
        if (input.includeContext === true) {
            await attachMemberContext(resources, project, definition.steps[0].members, input.contextRevision);
        }
        await host.call({ op: 'start', definition });
        runs.set(task.id, { id, roster });
        try { await save(next); }
        catch (error) { await settle({ id: task.id, stage: 'failed' }); throw error; }
        try { await host.call({ op: 'dispatch', id, task: task.id, method: '', text }); }
        catch {
            const updated = structuredClone(next);
            const failed = updated.find(p => p.id === project.id).tasks[0];
            interrupt(failed, '未能发起拟单，请检查助理引擎。');
            await save(updated);
            await settle(failed);
        }
        return task;
    }

    async function approve(next, project, task, input) {
        check(task.stage === 'pending', '该方案已处理。');
        const { revision, steps } = batch(project, task);
        check(task.revision === revision && input.revision === revision, '方案或岗位能力已变化，请重新拟单并核对。');
        confirmNative(capabilities, input, steps);
        confirmDelegation(capabilities, input, steps);
        expandTeams(steps, profiles);
        if (steps.some(s => s.engine !== 'offline')) {
            check(capabilities.acp && input.confirm === true, '请先确认向执行引擎发送任务和获准的前置交付。');
            if (input.includeContext === true) {
                await attachMemberContext(resources, project, steps, input.contextRevision);
            }
        }
        const id = 'batch-' + randomUUID();
        task.stage = 'running';
        record(task, 'approved', '已批准开工，等待执行端接单。');
        // Persist the intent before handing work to any external engine. A restart
        // may interrupt this run, but cannot automatically replay a paid request.
        await save(next);
        const updated = structuredClone(next);
        const current = updated.find(p => p.id === project.id).tasks.find(t => t.id === task.id);
        // A fast worker may report before batch.start has returned its first snapshot.
        progress?.begin(id, task.id, current.steps);
        try {
            const state = await host.call({ op: 'batch.start', id, text: task.text, steps });
            runs.set(task.id, { id, batch: true });
            feedback(current, state);
        } catch (error) {
            if (!runs.has(task.id)) progress?.end(id);
            if (error.message === busyMessage) {
                current.stage = 'pending';
                current.events.pop();
                await save(updated);
                throw new RequestError('已有 4 个会话执行中，稍后可再次批准。');
            }
            interrupt(current, '启动批次失败，请检查引擎和宿主版本。未自动重试。');
        }
        progress?.capture(id, current.steps);
        await save(updated);
        await settle(current);
    }

    async function handle(next, project, input, task, textField, creationId) {
        const { op } = input;
        if (op === 'project.auto' || op === 'project.revise' || (op === 'project.review' && input.decision === 'rework')) {
            let note;
            if (task) {
                const permitted = op === 'project.review' ? task.stage === 'review' : ['pending', 'failed', 'rejected'].includes(task.stage);
                check(permitted && !task.nextId, '当前工单不能重新拟单。');
                note = textField(input.feedback, '修改意见', 2048);
            }
            const group = project.groups.find(g => g.id === (task ? task.groupId : input.groupId));
            check(group, '未知的工作组。');
            return startPlan(next, project, group, task?.text ?? textField(input.text, '任务', 8192), input, task, note, creationId);
        }
        if (op === 'project.approve') {
            await approve(next, project, task, input);
            return task;
        }
        if (op === 'project.review') {
            check(task.stage === 'review' && input.decision === 'accept', '请先等待交付，或检查验收决定。');
            task.reviewNote = textField(input.feedback ?? '', '验收反馈', 2048, true);
            task.stage = 'done';
            record(task, 'accepted', '验收通过' + (task.reviewNote ? ' · ' + task.reviewNote : ''));
        } else if (op === 'project.cancel') {
            check(['pending', 'planning', 'running'].includes(task.stage), '该方案已结束。');
            if (task.stage === 'pending') {
                task.stage = 'withdrawn';
                for (const step of task.steps) step.status = 'cancelled';
                record(task, 'withdrawn', '方案已撤回，未派工。');
            } else await refresh(project, task, true);
        } else throw new RequestError('未知派工操作。');
        await save(next);
        await settle(task);
        return task;
    }
    return { handle, refresh, settle };
}
