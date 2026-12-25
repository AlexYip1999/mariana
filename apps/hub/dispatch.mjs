import { randomUUID } from 'node:crypto';
import { childrenOf, confirmNative, engineError, RequestError } from './native.mjs';
import { confirmDelegation, executionMode, expandTeams, hasAutonomy, verifiedDelegates } from './subteams.mjs';
import { attachMemberContext, memberIdentity } from './resources.mjs';
import { buildRoster, makePrompt, parsePlan, planLocal, plannerRevision, supportsPlannerAdapter } from './planner.mjs';
import { assignNodeIds, computeReworkScope, contractDigest, parsePlanV2, requiresReview } from './organization-v2.mjs';
import { createVerifierRegistry } from './verifiers.mjs';
import { instantiate, workflowCurrent } from './workflows.mjs';

import { configuration, digest, inputDigest, observe, observeChildren, finishObservation, handoff, readDelivery, receiveArtifact,
    stampVerification, validProof, verifyDelivery } from './delivery.mjs';

const stamp = () => new Date().toISOString();
const busyMessage = 'team already running or four active teams reached';
const statusLabels = {
    running: '接单执行', succeeded: '已交付', failed: '执行失败', rejected: '拒绝交付', cancelled: '已取消',
    waiting_review: '待人工验收',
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
    for (const item of task.observations ?? []) {
        if (item.status === 'running') finishObservation(task, item.attemptId, 'interrupted');
    }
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
        const instructions = task.workflow && step.lesson ?
            seat.instructions + '\n本项目本岗经验（仅作参考，以本次目标和验收要求为准）：\n' + step.lesson : seat.instructions;
        return {
            id, memberId, name, engine, instructions, goal, acceptance, after,
            ...(step.humanGate && { humanGate: true }),
            ...(step.reused && { reused: true, result: step.result }),
            ...(step.verifier && { verifier: step.verifier }),
            ...executionMode(member),
        };
    });
    const base = [project.id, task.id, task.groupId, task.text, task.feedback];
    if (task.workflow) base.push(task.workflow, workflowCurrent(project, task), task.steps.map(step => step.module));
    // Keep the exact 0.1.3 digest for pre-upgrade pending proposals.
    const revision = !task.planId && !task.schemaVersion && !task.reworkScope
        ? digest([...base, steps, assignments])
        : digest([...base, task.planId, task.schemaVersion, task.strategy, contractDigest(task.sharedContract),
            task.reworkScope, steps, assignments, task.steps.map(s => [s.nodeId, s.deliverable, s.inputs, s.exports,
                s.reused ? s.verification : null, s.reused ? s.artifactRef : null, s.reworkTarget])]);
    return { revision, steps };
}

// This is a view of the current roster. Never persist it on the proposal
// or use it instead of checking the revision again at dispatch time.
export function staleProposal(project, task) {
    return task.mode === 'auto' && ['pending', 'waiting_human_review', 'verification_error'].includes(task.stage) &&
        batch(project, task).revision !== task.revision;
}

function propose(project, task, orders, priorSteps = []) {
    const withIds = assignNodeIds(orders, priorSteps);
    task.planId = task.planId ?? ('plan_' + randomUUID().replace(/-/g, '').slice(0, 12));
    const planning = task.observations?.findLast(o => o.phase === 'planning');
    if (planning) planning.planId = task.planId;
    task.steps = withIds.map(order => {
        const member = project.members.find(m => m.id === order.memberId);
        check(member);
        return { ...order, configDigest: configuration(member), profileId: memberIdentity(project.id, member), name: member.name,
            engine: member.engine, ...executionMode(member), status: 'pending', result: '' };
    });
    task.revision = batch(project, task).revision;
    task.stage = 'pending';
    record(task, 'planned', task.planner.name + ' 提交了 ' + orders.length + ' 张工单，等待批准。');
}

export function restoreAutomatic(project, task) {
    check(task.planner && typeof task.planner.name === 'string' && Array.isArray(task.events) && task.events.length <= 512);
    check(task.events.every(event => typeof event?.type === 'string' && typeof event.text === 'string' && typeof event.at === 'string'));
    check(task.steps.every(s => ['goal', 'reason', 'acceptance', 'result'].every(k => typeof s[k] === 'string') &&
        ['pending', 'running', 'succeeded', 'failed', 'cancelled', 'rejected', 'waiting_review'].includes(s.status)));
    if (task.detached) {
        check(task.steps.every((s, i) => s.id === 'D' + (i + 1) && project.groups.some(g => g.id === s.groupId) &&
            Array.isArray(s.after) && new Set(s.after).size === s.after.length &&
            s.after.every(id => task.steps.slice(0, i).some(other => other.id === id))));
    } else if (task.steps.length) batch(project, task);
    else check(['planning', 'failed', 'rejected', 'withdrawn', 'clarification_required'].includes(task.stage));
    if (task.stage === 'running' && task.nextWave && controlled(task) && ready(task).length) {
        task.stage = 'pending';
        delete task.nextWave;
        delete task.authorization;
        record(task, 'recovered', '已恢复上段交付，请核对并批准剩余工单。');
        return true;
    }
    if (task.stage === 'planning' || task.stage === 'running') {
        interrupt(task, '本地服务重启，执行中断。为避免重复派工，未自动重试。');
        return true;
    }
    return false;
}

function acceptProposal(task, project, run, state, verifiers) {
    const order = state.tasks.find(t => t.id === task.id);
    check(order);
    if (order.stage === 'running' || order.stage === 'waiting') return;
    if (order.stage === 'withdrawn') {
        task.stage = 'withdrawn';
        record(task, 'withdrawn', '已停止拟单。');
    } else if (order.stage === 'done') {
        // Only structured suggestions may cross the planner-to-executor boundary.
        let orders;
        if (run.schemaVersion === 2) {
            const parsed = parsePlanV2(order.result, run.roster, verifiers.forProject(project.id), task.sharedContract);
            task.schemaVersion = 2;
            task.strategy = parsed.strategy;
            task.rationale = parsed.rationale;
            if (parsed.sharedContract) task.sharedContract = parsed.sharedContract;
            if (parsed.kind === 'clarification') {
                task.questions = parsed.questions;
                task.clarification = { questions: parsed.questions, reason: parsed.rationale };
                task.steps = [];
                task.stage = 'clarification_required';
                record(task, 'clarification', task.planner.name + ' 请求补充信息：' + parsed.questions.join('；'));
                return;
            }
            orders = parsed.steps;
        } else {
            orders = parsePlan(order.result, run.roster);
        }
        for (const step of orders) {
            const offered = run.roster.find(s => s.memberId === step.memberId && s.groupId === step.groupId);
            const current = project.members.find(m => m.id === step.memberId);
            check(current && JSON.stringify(current.skills) === JSON.stringify(offered.skills),
                '拟单期间承接岗位能力已变化，请重新拟单。');
        }
        propose(project, task, orders, run.priorSteps ?? []);
    } else if (order.stage === 'rejected') {
        task.stage = 'rejected';
        task.error = order.result || '助理拒绝了本次拟单，请调整目标或职责后重试。';
        record(task, 'rejected', task.error);
    } else {
        interrupt(task, engineError(order.history?.at(-1)?.code) ?? '助理未能生成方案，请检查引擎或调整目标后重新拟单。');
    }
}

function summaryOf(step) {
    if (!step.delegated.length) return ' · 主管自行完成';
    const revised = step.coordination?.decisions.flatMap(d => d.jobs).filter(job => job.attempts === 2).length;
    return ' · 子团队 ' + step.delegated.length + ' 人已完成' + (revised ? '，其中 ' + revised + ' 人重做后通过' : '');
}

const controlled = task => task.schemaVersion === 2 || !!task.reworkScope;
const isArtifact = s => !!s.deliverable;
const ready = task => task.steps.filter(s => s.status === 'pending' &&
    s.after.every(id => task.steps.some(p => p.id === id && p.status === 'succeeded' && p.verification?.status === 'passed')));

export function createDispatch({ host, capabilities, runs, save, resources, profiles, progress, store, roleSessions, verifiers = createVerifierRegistry() }) {
    function checkRules(project, task, input) {
        const allowed = verifiers.forProject(project.id);
        for (const step of task.steps) {
            const rule = step.verifier;
            if (!rule || rule.id === 'human') continue;
            const entry = allowed.lookup(rule.id, rule.version);
            check(entry && entry.hash === rule.hash, '验收器已改变或未获项目授权，请重新拟单。');
            if (rule.hash && input && (step.status === 'pending' || step.verification?.status === 'error')) {
                check(input.confirmVerifiers === true, '请先确认隔离验收器的输入和次数。');
            }
        }
    }

    async function validateResults(project, task) {
        checkRules(project, task);
        for (const step of task.steps.filter(s => s.status === 'succeeded')) {
            if (!task.planId && !controlled(task)) continue;
            const content = await readDelivery(store, project, task, step);
            check(validProof(task, step, content), step.id + ' 的独立验收失效，请重新核对。');
            const { evidence } = await handoff(store, project, task, step);
            check(step.inputDigest === inputDigest(task, step, evidence), step.id + ' 的前置输入发生变化。');
            if (step.contextRevision && step.reused) await resources.contexts([], step.contextRevision);
        }
    }

    async function conclude(project, task) {
        delete task.nextWave;
        const failure = task.steps.find(s => ['failed','rejected'].includes(s.status));
        if (failure) {
            task.stage = failure.verification?.status === 'error' ? 'verification_error' : failure.status;
            task.error = failure.id + ' · ' + (failure.error || (failure.status === 'rejected' ? '已拒绝交付' : '执行失败'));
            record(task, task.stage, task.error);
            return;
        }
        task.waitingReview = task.steps.filter(s => s.status === 'waiting_review').map(s => s.id);
        if (ready(task).length) {
            task.stage = 'running';
            task.nextWave = true;
        } else if (task.waitingReview.length) {
            task.stage = 'waiting_human_review';
            record(task, 'waiting_review', '等待人工验收 ' + task.waitingReview.join('、'));
        } else {
            check(task.steps.length && task.steps.every(s => s.status === 'succeeded' && s.result), '工单尚未全部完成。');
            await validateResults(project, task);
            const used = new Set(task.steps.flatMap(s => s.after));
            task.result = task.steps.filter(s => !used.has(s.id)).map(s => s.id + ' · ' + s.name + '\n' + s.result).join('\n\n');
            task.stage = 'review';
            record(task, 'review', task.planner.name + ' 收到全部 ' + task.steps.length + ' 张工单的交付，等待你验收。');
        }
    }

    async function feedback(project, task, run, state) {
        const { indexes, segment } = run;
        check(state.steps?.length === indexes.length && Array.isArray(state.events) &&
            ['running','segment_done','withdrawn','failed','rejected','done'].includes(state.stage));
        if (segment) check(state.segment === segment && task.segment?.id === segment &&
            task.segment.planId === task.planId && task.segment.nodes.length === indexes.length, '执行段与当前方案不符。');
        // Validate the complete snapshot before using any of its contents.
        const rows = state.steps.map((row, i) => {
            const step = task.steps[indexes[i]];
            check(row.id === step.id && (row.status === 'pending' || Object.hasOwn(statusLabels, row.status)));
            if (segment) check(row.attemptId === step.attemptId && row.nodeId === step.nodeId &&
                task.segment.nodes[i] === step.nodeId, '执行回执与审批节点不匹配。');
            return { row, step };
        });
        if (state.stage === 'segment_done') {
            const gates = rows.filter(({row}) => row.status === 'waiting_review').map(({row}) => row.id);
            check(segment && gates.length && JSON.stringify(gates) === JSON.stringify(state.waitingReview) &&
                rows.every(({row}) => ['waiting_review','succeeded'].includes(row.status)), '人工验收快照不完整。');
        }
        if (state.stage === 'done') check(rows.every(({row}) => row.status === 'succeeded'));
        for (const { row, step } of rows) {
            const delivered = ['succeeded','waiting_review'].includes(row.status);
            if (step.receiptVerified) {
                check(delivered && (step.artifactRef ? step.artifactBytes === row.artifactBytes : row.result === step.result));
                continue;
            }
            if (delivered) {
                if (segment) check(!!step.humanGate === (row.status === 'waiting_review'), '人工审核状态不匹配。');
                if (step.nativeTeam) step.children = childrenOf(row.nativeTeam);
                if (step.delegation) Object.assign(step, verifiedDelegates(step.delegation, row));
                let content;
                if (segment && isArtifact(step)) {
                    try { content = await receiveArtifact(host, store, run, project, task, step, row); }
                    catch (error) {
                        // Retain the live batch until its immutable receipt can be read again.
                        if (error instanceof RequestError && /配额|存储|磁盘|落盘/.test(error.message)) {
                            task.error = '等待保存 ' + step.id + ' · ' + error.message;
                            delete step.children;
                            delete step.delegated;
                            delete step.coordination;
                            return;
                        }
                        throw error;
                    }
                } else {
                    check(typeof row.result === 'string' && row.result.trim());
                    content = step.result = row.result;
                }
                step.receiptVerified = true;
                observeChildren(task, step);
                await verifyDelivery(verifiers.forProject(project.id), store, project, task, step, content);
                if (task.error?.startsWith('等待保存')) delete task.error;
            } else {
                step.status = row.status;
                step.result = row.result ?? '';
                if (row.error) step.error = engineError(row.code) ?? row.error;
                if (['failed','cancelled','rejected'].includes(row.status)) finishObservation(task, step.attemptId, row.status);
            }
        }
        const events = task.history.slice(run.offset);
        check(events.length <= state.events.length && events.every((e, i) =>
            e.id === state.events[i].id && e.status === state.events[i].status), '执行段历史不连续。');
        for (const item of state.events.slice(events.length)) {
            const step = rows.find(({step}) => step.id === item.id)?.step;
            check(step && Object.hasOwn(statusLabels, item.status));
            task.history.push({ id: step.id, target: step.memberId, status: item.status,
                ...(segment && { segment, nodeId: step.nodeId, attemptId: step.attemptId }) });
            record(task, item.status === 'running' ? 'started' : item.status,
                step.id + ' · ' + step.name + ' ' + statusLabels[item.status] +
                (item.status === 'succeeded' && step.children ? ' · 已核实 2 个原生子 Agent 完成' : '') +
                (item.status === 'succeeded' && step.delegated ? summaryOf(step) : ''));
        }
        if (state.stage === 'running') return;
        if (state.stage === 'withdrawn') {
            task.stage = 'withdrawn';
            for (const step of task.steps) if (['pending','running','waiting_review'].includes(step.status)) step.status = 'cancelled';
            record(task, 'withdrawn', '已撤回未完成的工单。');
        } else {
            if (['failed','rejected'].includes(state.stage)) check(rows.some(({row}) => row.status === state.stage));
            await conclude(project, task);
        }
    }

    async function refresh(project, task, cancel = false) {
        const run = runs.get(task.id);
        check(run);
        const op = (run.batch ? 'batch.' : '') + (cancel ? 'cancel' : 'status');
        try {
            const state = await host.call({ op, id: run.id, task: task.id }).catch(error => {
                if (cancel) return host.call({ op: run.batch ? 'batch.status' : 'status', id: run.id });
                throw error;
            });
            if (run.batch) await feedback(project, task, run, state);
            else {
                acceptProposal(task, project, run, state, verifiers);
                if (task.stage !== 'planning') finishObservation(task, run.attempt, task.stage);
            }
            if (cancel && (task.nextWave || task.stage === 'waiting_human_review' || task.error?.startsWith('等待保存'))) {
                delete task.nextWave;
                task.stage = 'withdrawn';
                for (const step of task.steps) if (['pending','running','waiting_review'].includes(step.status)) step.status = 'cancelled';
                record(task, 'withdrawn', '已停止后续派发。');
            }
        } catch (error) {
            interrupt(task, error instanceof RequestError ? error.message :
                run.batch ? '派工会话中断，未自动重试。' : '拟单失败，请检查引擎和方案格式。');
        }
        if (run.batch) progress?.capture(run.id, task.steps);
    }

    async function settle(task) {
        const run = runs.get(task.id);
        if (!run || (['running','planning'].includes(task.stage) && !task.nextWave)) return;
        progress?.end(run.id);
        try { await host.call({ op: run.batch ? 'batch.stop' : 'stop', id: run.id }); }
        catch { /* Never replay an external request after a disconnect. */ }
        runs.delete(task.id);
    }

    async function startPlan(next, project, group, text, input, parent, feedbackText, creationId) {
        const schemaVersion = input.schemaVersion === undefined ?
            (parent ? parent.schemaVersion ?? 1 : project.intelligent ? 2 : 1) : input.schemaVersion;
        check([1, 2].includes(schemaVersion) && (!parent?.schemaVersion || parent.schemaVersion === schemaVersion),
            '不支持更换拟单协议版本，请核对后重新提交。');
        if (schemaVersion === 2) {
            check(capabilities.verifiedBatch?.version === 1 && capabilities.segmentedBatch?.version === 1,
                '当前宿主不支持 schemaVersion 2 的分段验收，请升级宿主。');
        }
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
            id: creationId ?? randomUUID(),
            rootTaskId: parent?.rootTaskId ?? parent?.id ?? creationId,
            schemaVersion,
            mode: 'auto', groupId: group.id, text, createdAt: stamp(),
            stage: 'planning', result: '', history: [], events: [], steps: [], revision: '',
            observations: [],
            planner: { name: lead?.name ?? '本地助理', engine: lead?.engine ?? 'offline',
                ...(lead?.model && { model: lead.model }) },
        };
        // This is a display link only. Never include chat context in a plan or batch.
        const conversationId = parent ? parent.conversationId : input.conversationId;
        if (conversationId !== undefined) task.conversationId = conversationId;
        if (lead) task.leadName = lead.name;
        if ((parent?.sharedContract && parent.strategy !== 'contract_first') || input.op === 'project.continue')
            task.sharedContract = parent.sharedContract;
        if (parent?.stage === 'clarification_required') {
            task.answers = [...(parent.answers ?? []), { questions: parent.questions, answer: feedbackText }];
            task.text = text = text + '\n补充说明：' + feedbackText;
            check(Buffer.byteLength(text) <= 8192, '原任务和澄清答复合计不能超过 8192 字节。');
        }
        if (parent) {
            task.parentId = parent.id;
            task.feedback = feedbackText;
            parent.nextId = task.id;
            parent.reviewNote = feedbackText;
            const rework = parent.stage === 'review';
            if (rework) parent.stage = 'rejected';
            else if (parent.stage === 'contract_ready') parent.stage = 'done';
            else if (['pending','clarification_required','waiting_human_review','verification_error'].includes(parent.stage)) {
                parent.stage = 'withdrawn';
                for (const step of parent.steps) if (['pending','waiting_review'].includes(step.status)) step.status = 'cancelled';
            }
            record(parent, rework ? 'rework' : 'revised', '重新拟单 · ' + feedbackText);
        }
        project.tasks.unshift(task);
        const options = { text, roster, leadId: lead?.id, feedback: feedbackText, contract: task.sharedContract,
            prior: parent?.detached || input.op === 'project.continue' ? undefined : parent?.steps };
        record(task, 'planning', task.planner.name + (task.planner.engine === 'offline' ?
            ' 按目标、岗位能力和组织范围匹配成员。' : ' 正在分析目标和岗位目录。'));
        if (task.planner.engine === 'offline') {
            const attempt = observe(task, null, 'planning');
            if (schemaVersion === 2 && /^(?:帮我)?(?:处理一下|看看|处理|做一下|弄一下)[。！! ]*$/u.test(text)) {
                task.questions = ['希望交付什么结果，使用哪些资料？'];
                task.clarification = { questions: task.questions, reason: '缺少目标或交付要求' };
                task.stage = 'clarification_required';
            } else {
                const orders = planLocal({ ...options, schemaVersion });
                if (schemaVersion === 2) {
                    task.strategy = orders.length === 1 ? 'single_owner' : 'staged_dag';
                    task.rationale = orders.length === 1 ? '单一岗位可以完成目标' : '根据明确的岗位职责和先后顺序拆单';
                }
                propose(project, task, orders, options.prior);
            }
            finishObservation(task, attempt, task.stage);
            await save(next);
            return task;
        }
        const id = 'planner-' + randomUUID();
        if (schemaVersion === 2) {
            check(supportsPlannerAdapter(capabilities, 2), '当前宿主不支持 schemaVersion 2，请升级宿主。');
        }
        const adapted = supportsPlannerAdapter(capabilities, schemaVersion);
        const definition = {
            id, name: project.name,
            ...(adapted && { plannerAdapter: { version: 1, schemaVersion } }),
            steps: [{
                name: 'plan', role: 'planner', action: 'plan', decision: 'proposed',
                members: [{ id: lead.id, label: lead.name, engine: lead.engine, ...(lead.model && { model: lead.model }),
                    instructions: makePrompt({ ...options, adapted, schemaVersion }) }],
            }],
        };
        if (input.includeContext === true) {
            await attachMemberContext(resources, project, definition.steps[0].members, input.contextRevision);
        }
        await host.call({ op: 'start', definition });
        const attempt = observe(task, null, 'planning');
        runs.set(task.id, { id, roster, attempt, schemaVersion, priorSteps: options.prior ?? [] });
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

    function requireCapabilities(task) {
        if (!controlled(task)) return;
        check(capabilities?.verifiedBatch?.version === 1 && capabilities?.segmentedBatch?.version === 1,
            '当前宿主无法保证独立验收与安全复用，请升级后再批准。');
        if (task.steps.some(isArtifact)) {
            const channel = capabilities.artifactChannel;
            check(channel?.version === 1 && channel.maxArtifactBytes >= 1048576 && channel.chunkBytes === 16384,
                '当前宿主不支持此产物通道，请升级后再批准。');
        }
    }

    async function prepare(project, task, input) {
        const { revision, steps } = batch(project, task);
        if (task.workflow) {
            check(workflowCurrent(project, task), '工作流或岗位配置已变化，请重新选择。');
            check(steps.every(step => Buffer.byteLength(step.instructions) <= 8192), '职责与岗位经验合计超限，请缩短或不附带经验。');
        }
        check(task.revision === revision && input.revision === revision, '方案或岗位能力已变化，请重新拟单并核对。');
        requireCapabilities(task);
        checkRules(project, task, input);
        await validateResults(project, task);
        const targets = steps.filter((_, i) => task.steps[i].status === 'pending');
        if (targets.length) {
            if (task.schemaVersion === 2) {
                check(task.steps.every(step => (!step.after.length || Array.isArray(step.inputs)) &&
                    (!requiresReview(step) || step.humanGate)), '旧方案缺少交接声明或人工验收点，请重新拟单。');
                check(!task.steps.some(s => s.status === 'pending' && s.inputs?.length && (s.delegation || s.nativeTeam)),
                    '获准的交接字段不能转交子团队，请改用单一承接岗位。');
            }
            if (task.nextWave && input === task.authorization) {
                input = { ...input };
                if (!targets.some(t => t.nativeTeam)) delete input.confirmNativeTeam;
                if (!targets.some(t => t.delegation && t.engine !== 'offline')) delete input.confirmDelegation;
                if (!targets.some(t => hasAutonomy(t.delegation) && t.engine !== 'offline')) delete input.confirmAutonomous;
            }
            confirmNative(capabilities, input, targets);
            confirmDelegation(capabilities, input, targets);
            expandTeams(targets, profiles);
            if (targets.some(s => s.engine !== 'offline')) {
                check(capabilities.acp && input.confirm === true, '请先确认向执行引擎发送任务和获准的前置交付。');
                if (input.includeContext === true) {
                    await attachMemberContext(resources, project, targets, input.contextRevision);
                }
            }
        }
        return steps;
    }

    async function launch(next, project, task, input, resumed = false) {
        const steps = await prepare(project, task, input);
        const segmented = controlled(task);
        const active = segmented ? ready(task) : task.steps;
        check(active.length, '没有就绪工单，请核对验收状态。');
        const indexes = active.map(s => task.steps.indexOf(s));
        const id = 'batch-' + randomUUID();
        const segment = segmented ? 'seg_' + randomUUID() : undefined;
        const run = { id, batch: true, indexes, offset: task.history.length, segment };
        const selected = [];
        for (const index of indexes) {
            const step = task.steps[index];
            const row = steps[index];
            step.nodeId ??= 'node_' + randomUUID();
            step.configDigest ??= configuration(project.members.find(m => m.id === step.memberId));
            if (input.includeContext && row.engine !== 'offline') step.contextRevision = input.contextRevision;
            const { evidence } = segmented ? await handoff(store, project, task, step) : {};
            if (segmented) {
                Object.assign(row, { after: [], nodeId: step.nodeId, evidence,
                    ...(step.deliverable && { deliverable: step.deliverable, artifactChannel: true }) });
                if (step.reworkTarget) {
                    const parent = project.tasks.find(t => t.id === task.parentId);
                    const old = parent?.steps.find(s => s.nodeId === step.nodeId && s.memberId === step.memberId);
                    check(old, '返工来源不匹配。');
                    row.feedback = task.feedback;
                    const draft = await readDelivery(store, project, parent, old);
                    if (draft) {
                        check(Buffer.byteLength(draft) <= 65536, '旧稿超过返工输入限制，请缩小范围或重新拟单。');
                        row.previousDraft = draft;
                    }
                }
            }
            if (segmented && row.engine !== 'offline') {
                check(Buffer.byteLength(JSON.stringify([task.text, task.sharedContract?.content, row])) < 120000,
                    step.id + ' 的授权输入超过引擎上限，请缩小范围或重新拟单。');
            }
            selected.push(row);
        }
        const before = structuredClone(task);
        const activate = roleSessions.stage(project, task, selected, input);
        task.rootTaskId ??= task.id;
        task.planId ??= 'plan_' + randomUUID();
        for (const [i, step] of active.entries()) {
            const row = selected[i];
            step.inputDigest = inputDigest(task, step, row.evidence);
            const attempt = observe(task, step, task.reworkScope ? 'rework' : 'execution');
            if (segmented) row.attemptId = attempt;
        }
        if (segment) task.segment = { id: segment, planId: task.planId, nodes: active.map(s => s.nodeId) };
        delete task.nextWave;
        task.stage = 'running';
        if (!resumed) record(task, 'approved', '已批准开工，等待执行端接单。');
        // Only consent metadata survives the intent write. Regenerate private
        // contexts from the approved pins immediately before every new wave.
        task.authorization = Object.fromEntries(['revision','confirm','confirmAutonomous','confirmNativeTeam',
            'confirmDelegation','includeContext','contextRevision','confirmVerifiers'].filter(k => input[k] !== undefined).map(k => [k, input[k]]));
        await save(next);
        const updated = structuredClone(next);
        const owner = updated.find(p => p.id === project.id);
        const current = owner.tasks.find(t => t.id === task.id);
        progress?.begin(id, task.id, current.steps);
        try {
            await activate?.();
            const state = await host.call({
                op: 'batch.start', id, text: task.text, steps: selected,
                ...(task.sharedContract?.content && { contract: task.sharedContract.content }),
                ...(segmented && { verified: true, segmented: true, segment, planId: task.planId }),
            });
            runs.set(task.id, run);
            // A verified wave is polled after its durable intent. Even an
            // immediately completed batch follows the same commit boundary.
            if (segmented) return;
            await feedback(owner, current, run, state);
        } catch (error) {
            if (!runs.has(task.id)) progress?.end(id);
            if (error.message === busyMessage && !resumed) {
                delete before.decisions?.[input.requestId];
                owner.tasks[owner.tasks.indexOf(current)] = before;
                await save(updated);
                throw new RequestError('已有 4 个会话执行中，稍后可再次批准。');
            }
            interrupt(current, '启动批次失败，请检查引擎和宿主版本。未自动重试。');
        }
        progress?.capture(id, current.steps);
        await save(updated);
        await settle(current);
    }

    async function approve(next, project, task, input) {
        check(task.stage === 'pending', '该方案已处理。');
        if (task.steps.every(s => s.reused)) {
            await prepare(project, task, input);
            await conclude(project, task);
            await save(next);
            return;
        }
        await launch(next, project, task, input);
    }

    async function advance(next, project, task) {
        check(task.nextWave && task.stage === 'running');
        try {
            await launch(next, project, task, task.authorization, true);
        } catch (error) {
            if (runs.has(task.id)) throw error;
            interrupt(task, error instanceof RequestError ? error.message : '无法确认后续执行范围，请核对后重新拟单。');
            delete task.nextWave;
            await save(next);
        }
    }

    async function rework(next, project, task, input, textField, creationId) {
        const rollback = input.op === 'project.rollback';
        check(['review','failed','rejected','waiting_human_review','done'].includes(task.stage) && !task.nextId &&
            (!task.detached && (rollback || task.stage !== 'done')), '当前工单不能发起局部返工。');
        const targets = input.targetIds;
        check(Array.isArray(targets) && targets.length && task.steps.length, '请指定至少一个需要返工的工单编号。');
        const feedback = rollback ? '回滚历史交付并重新核对下游' : textField(input.feedback, '返工意见', 2048);
        const rootTaskId = task.rootTaskId ?? task.id;
        const rounds = project.tasks.filter(t => (t.rootTaskId ?? t.id) === rootTaskId && t.reworkScope &&
            !t.rollbackFrom && t.events.some(event => event.type === 'approved'));
        check(rollback || rounds.length < 2, '已达两轮局部返工上限，请回滚、重新拟单或人工接管。');
        const current = task.steps.map(s => {
            const member = project.members.find(m => m.id === s.memberId);
            check(member && s.nodeId, '旧记录缺少可核对的工单标识，请重新拟单。');
            const { model, nativeTeam, delegation, ...base } = s;
            return { ...base, ...executionMode(member), profileId: memberIdentity(project.id, member),
                configDigest: configuration(member) };
        });
        const prior = structuredClone(task.steps);
        const changed = new Set(targets);
        const historical = rollback && project.tasks.find(t => t.id === input.sourceTaskId);
        if (rollback) {
            check(targets.length === 1 && historical && historical.id !== task.id &&
                historical.rootTaskId === rootTaskId && !historical.detached, '回滚版本不在当前任务历史内。');
            const i = current.findIndex(s => s.id === targets[0]);
            const old = historical.steps.find(s => s.nodeId === current[i]?.nodeId);
            check(old && old.status === 'succeeded' && old.inputDigest === current[i].inputDigest &&
                old.configDigest === current[i].configDigest && old.after.every(id =>
                    historical.steps.find(p => p.id === id)?.verification?.outputDigest ===
                    task.steps.find(p => p.id === id)?.verification?.outputDigest), '历史输入或执行配置已改变，无法回滚。');
            prior[i] = structuredClone(old);
            prior[i].sourcePlanId ??= historical.planId;
            changed.clear();
            for (const s of current) if (s.after.includes(old.id)) changed.add(s.id);
        }
        for (const step of prior) {
            if (step.status !== 'succeeded') continue;
            try {
                const content = await readDelivery(store, project, task, step);
                if (!validProof(task, step, content)) delete step.verification;
                const { evidence } = await handoff(store, project, task, step);
                if (step.inputDigest !== inputDigest(task, step, evidence)) delete step.verification;
                if (step.contextRevision) await resources.contexts([], step.contextRevision);
            } catch { delete step.verification; }
        }
        const scope = computeReworkScope({ steps: current, priorSteps: prior, targetIds: [...changed],
            contractChanged: input.contractChanged === true });
        if (rollback) check(scope.reusedIds.includes(targets[0]), '历史产物已失效，无法回滚。');
        const child = {
            id: creationId ?? randomUUID(), rootTaskId, planId: 'plan_' + randomUUID(),
            parentId: task.id, conversationId: task.conversationId, schemaVersion: task.schemaVersion ?? 1,
            ...(task.workflow && { workflow: task.workflow }),
            strategy: task.strategy, rationale: task.rationale, mode: 'auto', groupId: task.groupId, text: task.text,
            feedback, createdAt: stamp(), stage: 'pending', result: '', history: [], events: [], observations: [],
            planner: task.planner, sharedContract: task.sharedContract, reworkScope: scope,
            ...(rollback && { rollbackFrom: historical.id }),
            steps: current.map((s, index) => {
                if (scope.reusedIds.includes(s.id)) {
                    const { progress, progressId, ...receipt } = prior[index];
                    return { ...receipt, reused: true, sourcePlanId: receipt.sourcePlanId ?? task.planId };
                }
                const fields = ['id','nodeId','memberId','profileId','groupId','name','engine','model','nativeTeam',
                    'delegation','goal','acceptance','reason','after','inputs','exports','deliverable','verifier',
                    'humanGate','configDigest','baseAcceptance','transferred','module','lesson'];
                return { ...Object.fromEntries(fields.filter(k => s[k] !== undefined).map(k => [k,s[k]])),
                    ...(targets.includes(s.id) && !rollback && { reworkTarget: true }), status: 'pending', result: '' };
            }),
        };
        child.revision = batch(project, child).revision;
        task.nextId = child.id;
        if (task.stage !== 'done') task.stage = 'rejected';
        const info = (rollback ? '回滚' : '局部返工') + ' · 重跑 ' + (scope.rerunIds.join('、') || '无') +
            '，复用 ' + (scope.reusedIds.join('、') || '无');
        record(task, 'rework', info);
        record(child, 'planned', info + '，等待批准。');
        project.tasks.unshift(child);
        await save(next);
        return child;
    }

    async function handle(next, project, input, task, textField, creationId) {
        const { op } = input;
        if (op === 'project.auto' && input.workflow !== undefined) {
            check(input.schemaVersion === 2 && !input.confirmPlanner && !input.includeContext,
                '工作流复用只生成本地 V2 待批方案。');
            const { workflow, orders } = instantiate(project, input.groupId, input.workflow);
            const fresh = {
                id: creationId, rootTaskId: creationId, groupId: input.groupId, conversationId: input.conversationId,
                text: textField(input.text, '任务', 8192), mode: 'auto', schemaVersion: 2, workflow,
                strategy: orders.length === 1 ? 'single_owner' : 'staged_dag',
                planner: { name: '项目工作流', engine: 'offline' }, stage: 'planning',
                createdAt: stamp(), result: '', observations: [], events: [], history: [],
            };
            propose(project, fresh, orders);
            requireCapabilities(fresh);
            project.tasks.unshift(fresh);
            await save(next);
            return fresh;
        }
        if (task && input.revision !== undefined) check(input.revision === task.revision, '方案版本已变化，请刷新。');
        if (op === 'project.auto' || op === 'project.revise' || (op === 'project.review' && input.decision === 'rework')) {
            let note;
            if (task) {
                const permitted = op === 'project.review' ? task.stage === 'review' : ['pending', 'failed', 'rejected', 'clarification_required', 'waiting_human_review', 'verification_error'].includes(task.stage);
                check(permitted && !task.nextId, '当前工单不能重新拟单。');
                note = textField(input.feedback, '修改意见', 2048);
            }
            const group = project.groups.find(g => g.id === (task ? task.groupId : input.groupId));
            check(group, '未知的工作组。');
            return startPlan(next, project, group, task?.text ?? textField(input.text, '任务', 8192), input, task, note, creationId);
        }
        if (op === 'project.rework_partial' || op === 'project.rollback') {
            return rework(next, project, task, input, textField, creationId);
        }
        if (op === 'project.continue') {
            check(task.stage === 'contract_ready' && !task.nextId && task.sharedContract &&
                input.contractDigest === contractDigest(task.sharedContract), '契约确认已失效。');
            const group = project.groups.find(g => g.id === task.groupId);
            return startPlan(next, project, group, task.text, input, task, '按已确认契约拟定下游工单', creationId);
        }
        if (op === 'project.node_review' || op === 'project.recheck') {
            const manual = op === 'project.node_review';
            check(task.stage === (manual ? 'waiting_human_review' : 'verification_error'), '当前节点已经处理。');
            const step = task.steps.find(s => s.id === input.stepId);
            check(step && step.attemptId === input.attemptId && step.verification &&
                (manual ? step.status === 'waiting_review' : step.verification.status === 'error'), '验收目标已变化。');
            check(input.revision === task.revision && batch(project, task).revision === input.revision,
                '审批版本或岗位能力已变化，请重新核对。');
            const content = await readDelivery(store, project, task, step);
            const { evidence } = await handoff(store, project, task, step);
            if (step.contextRevision) await resources.contexts([], step.contextRevision);
            check(step.verification.attemptId === step.attemptId && step.verification.nodeId === step.nodeId &&
                step.verification.rootTaskId === task.rootTaskId && step.verification.planId === task.planId &&
                step.verification.configDigest === step.configDigest &&
                step.verification.inputDigest === inputDigest(task, step, evidence) &&
                step.verification.outputDigest === digest(content) && step.verification.contractDigest === contractDigest(task.sharedContract),
                '待审产物或契约已变化。');
            if (manual) {
                check(['accept','reject'].includes(input.decision), '未知的人工验收决定。');
                const accept = input.decision === 'accept';
                const note = textField(input.feedback ?? '', '验收意见', 2048, accept);
                stampVerification(task, step, { verifierId: 'human', verifierVersion: '1',
                    reviewer: 'local-user', status: accept ? 'passed' : 'failed', summary: note }, content);
                step.status = accept ? 'succeeded' : 'rejected';
                if (!accept) step.error = note;
                finishObservation(task, step.attemptId, step.status, step.verification);
                record(task, accept ? 'accepted' : 'rejected', step.id + (accept ? ' 人工验收通过' : ' 人工退回') + ' ' + note);
            } else {
                delete task.error;
                delete step.error;
                checkRules(project, task, input);
                await verifyDelivery(verifiers.forProject(project.id), store, project, task, step, content);
            }
            await conclude(project, task);
            if (task.nextWave) await launch(next, project, task, input);
            else await save(next);
            return task;
        }
        if (op === 'project.approve') {
            await approve(next, project, task, input);
            return task;
        }
        if (op === 'project.review') {
            check(task.stage === 'review' && input.decision === 'accept', '请先等待交付，或检查验收决定。');
            task.reviewNote = textField(input.feedback ?? '', '验收反馈', 2048, true);
            await validateResults(project, task);
            if (task.strategy === 'contract_first') {
                const step = task.steps[0];
                const content = await readDelivery(store, project, task, step);
                check(Buffer.byteLength(content) <= 16384, '公共契约太长，请退回精简。');
                task.sharedContract = { id: task.rootTaskId, version: task.planId, content };
                task.sharedContract.digest = contractDigest(task.sharedContract);
                task.stage = 'contract_ready';
            } else task.stage = 'done';
            record(task, 'accepted', '验收通过' + (task.reviewNote ? ' · ' + task.reviewNote : ''));
        } else if (op === 'project.cancel') {
            check(['pending','planning','running','clarification_required','waiting_human_review','verification_error','contract_ready'].includes(task.stage), '该方案已结束。');
            if (!['running','planning'].includes(task.stage)) {
                task.stage = 'withdrawn';
                for (const step of task.steps) if (['pending','waiting_review'].includes(step.status)) step.status = 'cancelled';
                record(task, 'withdrawn', '已撤回，停止后续派工。');
            } else await refresh(project, task, true);
        } else throw new RequestError('未知派工操作。');
        await save(next);
        await settle(task);
        return task;
    }
    return { handle, refresh, settle, advance, validateResults };
}
