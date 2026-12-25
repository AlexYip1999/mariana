import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createResources, ResourceError } from './resources.mjs';
import { jsonFile } from './storage.mjs';
import { createProjects } from './projects.mjs';
import { createChats } from './chats.mjs';
import { createProfiles } from './profiles.mjs';
import { createProgress } from './progress.mjs';
import { RequestError } from './native.mjs';

function check(valid, message) {
    if (!valid) throw new RequestError(message);
}

const safeKey = key => typeof key === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(key) && !key.endsWith('.');
const live = step => step.members.some(member => member.engine !== 'offline');

export async function createService({ home, dataDir, host, verifiers }) {
    const resources = createResources({ home, dataDir });
    const teams = new Map();
    const active = new Map();
    const sessions = new Map();
    const file = jsonFile(dataDir, 'teams.json');
    const capabilities = await host.call({ op: 'capabilities' });
    const profiles = createProfiles({ dataDir, resources, origins, capabilities });
    const progress = createProgress(host, capabilities);
    host.onDisconnect?.(() => progress.committed('host'));
    const projects = createProjects({ dataDir, host, verifiers, capabilities, resources, profiles, progress, hasConversation: id => chats.has(id) });
    const chats = createChats({ dataDir, host, capabilities, resources, profiles, progress, detachConversation: projects.detachConversation });

    async function origins(id) {
        if (!id) return [...await chats.identities(), ...await projects.identities()];
        if (id.startsWith('chat/')) return chats.identities();
        if (id.startsWith('member/')) return projects.identities();
        return [];
    }
    const plans = [];
    async function validate(definition) {
        if (Array.isArray(definition?.steps)) {
            check(!definition.steps.some(step => Array.isArray(step?.members) && step.members.some(m =>
                m?.nativeTeam || m?.autonomous !== undefined || m?.subteam !== undefined || m?.delegation !== undefined || m?.model !== undefined)),
                '顺序流程不启用子团队、原生子 Agent 或自选模型，请在会话或项目中发起。');
        }
        const plan = await host.call({ op: 'plan', definition });
        check(safeKey(plan.id) && plan.steps.every(step => safeKey(step.role)), '团队与角色标识需要为 1–64 位英文或数字开头的名称。');
        check(!teams.has(plan.id), '此团队标识已存在，请使用新标识。');
        // The public plan contains no private member instructions or context.
        return { id: plan.id, name: plan.name, steps: plan.steps };
    }
    for (const name of ['studio', 'review']) {
        const input = await readFile(new URL('../../resources/' + name + '-org.json', import.meta.url), 'utf8');
        const plan = await validate(JSON.parse(input));
        teams.set(plan.id, plan);
    }
    const saved = await file.read([]);
    check(Array.isArray(saved) && saved.length <= 64, '本地团队配置异常。');
    for (const item of saved) {
        const plan = await validate(item);
        teams.set(plan.id, plan);
        plans.push(plan);
    }

    async function role(scope) {
        const parts = typeof scope === 'string' ? scope.split('/') : [];
        const [id, key] = parts;
        if (parts.length === 3) {
            await profiles.load();
            if (profiles.get(scope)) return;
            check(id === 'chat' || id === 'member', '未知的 Agent。');
            const entries = await (id === 'chat' ? chats : projects).agents();
            check(entries.some(entry => entry.scope === scope), '未知对话或项目成员。');
        } else check(parts.length === 2 && teams.get(id)?.steps.some(step => step.role === key), '未知团队或角色。');
    }

    async function directory(store) {
        // A damaged chat or project store still reports its error on that tab,
        // without preventing access to the other stores and legacy workflows.
        try { return await store.agents(); }
        catch (error) {
            if (error instanceof RequestError || error instanceof ResourceError) return [];
            throw error;
        }
    }

    async function agents() {
        const rows = [...await directory(chats), ...await directory(projects)];
        try {
            await profiles.load();
            rows.push(...profiles.entries());
        } catch (error) {
            if (!(error instanceof RequestError || error instanceof ResourceError)) throw error;
        }
        // Only expose labels to the resource picker. Role instructions and
        // conversation histories are never needed for a binding confirmation.
        return [...new Map(rows.map(item => [item.scope, item])).values()];
    }

    async function prepare(team, includeContext) {
        const definition = structuredClone(team);
        if (!includeContext) return definition;
        const external = definition.steps.filter(live);
        const context = await resources.contexts(external.map(step => team.id + '/' + step.role));
        for (const step of external) {
            const role = team.id + '/' + step.role;
            for (const member of step.members) {
                if (member.engine !== 'offline') member.context = context.get(role);
            }
        }
        return definition;
    }

    async function handle(input) {
        const { op, id } = input;
        if (op.startsWith('agent.')) return profiles.handle(input);
        if (op.startsWith('chat.')) return chats.handle(input);
        if (op === 'project.tick') {
            // Advance both stores independently, even with all browser tabs closed.
            try { await projects(input); }
            finally { await chats.poll(); }
            return null;
        }
        if (op.startsWith('project.')) {
            if (op === 'project.auto' && input.conversationDraft !== undefined) {
                check(input.conversationId === undefined, '不能同时指定新会话和已有会话。');
                const { conversationDraft, ...plan } = input;
                const { id: conversationId, undo } = await chats.prepareConversation(input);
                try {
                    // Never pass a private Agent brief to the project planner.
                    const snapshot = await projects({ ...plan, conversationId });
                    return { ...snapshot, capabilities, conversationId };
                } catch (error) {
                    // A dispatch error may follow a durable planning intent.
                    if (!projects.referencesConversation(conversationId)) await undo();
                    throw error;
                }
            }
            const snapshot = await projects(input);
            return snapshot ? { ...snapshot, capabilities } : null;
        }
        // Project sessions use the same native host, but only their owner may control them.
        if (['stop', 'status', 'method', 'dispatch', 'cancel'].includes(op)) {
            if (op === 'status' && input.observe && !active.has(id)) return null;
            check(active.has(id), '团队未启动。');
            check(input.session === undefined || input.session === sessions.get(id), '团队已重新启动，请刷新后核对。');
        }
        switch (op) {
            case 'index':
                return {
                    capabilities, teams: [...teams.values()], active: [...active.values()],
                    agents: await agents(),
                    ...await resources.inventory(),
                };
            case 'previewTeam':
                return validate(input.definition);
            case 'save': {
                check(plans.length < 64, '最多保存 64 个自定义团队。');
                const plan = await validate(input.definition);
                await file.write([...plans, plan]);
                plans.push(plan);
                teams.set(plan.id, plan);
                return plan;
            }
            case 'remove': {
                const i = plans.findIndex(plan => plan.id === id);
                check(i !== -1 && !active.has(id), '只可删除已停止的自定义团队。');
                const { bindings, memories } = await resources.inventory();
                const owned = key => key.startsWith(id + '/') && key.split('/').length === 2;
                check(!Object.keys(bindings).some(owned) && !memories.some(m => owned(m.scope)),
                    '请先解除该团队的技能绑定并删除角色记忆。');
                await file.write(plans.filter(plan => plan.id !== id));
                plans.splice(i, 1);
                teams.delete(id);
                return;
            }
            case 'saveMemory':
                await role(input.scope);
                return resources.saveMemory(input);
            case 'setBindings':
                await role(input.role);
                return resources.setBindings(input);
            case 'deleteMemory':
                return resources.deleteMemory(input, role);
            case 'start': {
                const team = teams.get(id);
                check(team, '未知团队。');
                const external = team.steps.some(live);
                check(!external || capabilities.acp, '当前宿主未启用 ACP，仍可运行离线团队。');
                check(!external || input.confirm === true, '请先确认启用外部引擎。');
                const includeContext = external && input.includeContext === true;
                const definition = await prepare(team, includeContext);
                const result = await host.call({ op, definition });
                active.set(id, { id, includeContext });
                sessions.set(id, randomUUID());
                progress.committed('sequence');
                return { ...result, session: sessions.get(id) };
            }
            case 'stop': {
                const result = await host.call({ op, id });
                active.delete(id);
                sessions.delete(id);
                progress.committed('sequence');
                return result;
            }
            case 'status':
            case 'method':
            case 'dispatch':
            case 'cancel': {
                const result = await host.call(input);
                if (op !== 'status') progress.committed('sequence');
                return { ...result, session: sessions.get(id), includeContext: active.get(id).includeContext };
            }
            default:
                throw new RequestError('未知操作。');
        }
    }

    // Keep validation, activation and atomic local writes in the same order as requests.
    let tail = Promise.resolve();
    let queued = 0;
    function enqueue(operation) {
        check(queued < 32, '请求队列已满，请稍后重试。');
        queued++;
        const result = tail.then(operation).finally(() => queued--);
        tail = result.catch(() => {});
        return result;
    }
    return Object.assign(input => enqueue(() => handle(input)), {
        subscribeProgress: progress.subscribe, drain: () => tail, startedTeams: () => active.size,
        teamDefinition: id => safeKey(id) ? teams.get(id) : undefined,
        sequenceActivity: () => enqueue(async () => {
            const orders = [];
            for (const id of active.keys()) {
                if (!host.isAlive()) break;
                const { tasks } = await host.call({ op: 'status', id });
                const team = teams.get(id);
                for (const task of tasks) {
                    if (!['running', 'waiting'].includes(task.stage)) continue;
                    orders.push({ team: id, name: team.name, id: task.id, stage: task.stage,
                        title: task.text.slice(0, 60), method: task.method,
                        role: team.steps[task.step]?.members.map(m => m.label).join(' / ') });
                }
            }
            return orders;
        }),
        // Live ownership is independent of damaged or temporarily unreadable
        // histories. Include replies waiting for a successful disk write.
        async unfinished() {
            await tail;
            return projects.unfinished() + chats.unfinished() + active.size;
        },
    });
}
