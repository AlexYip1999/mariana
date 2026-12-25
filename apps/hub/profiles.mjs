import { randomUUID } from 'node:crypto';
import { nativeMode, RequestError } from './native.mjs';
import { describe, executionMode, profileOptions } from './subteams.mjs';
import { jsonFile } from './storage.mjs';

// A legacy identity keeps its resource key forever. Reusing one requires no
// edits to the source conversation, old tasks, skill pins or memory records.
const key = /^(?:chat\/[a-f0-9-]{36}\/agent|member\/[a-f0-9-]{36}\/[a-f0-9-]{36}|agent\/[a-f0-9-]{36}\/profile)$/;
export const validProfileId = id => typeof id === 'string' && key.test(id);
function check(value, message = 'Agent 档案无效，请检查 agents.json。') {
    if (!value) throw new RequestError(message);
}
function text(value, max, optional = false) {
    check(typeof value === 'string' && value.isWellFormed() && !value.includes('\0') &&
        (optional || value.trim()) && Buffer.byteLength(value) <= max, 'Agent 资料格式不正确或超过 ' + max + ' 字节。');
    return value.trim();
}
function fields({ id, name, engine = 'offline', instructions = '', skills = [], nativeTeam = false, model, subteam, autonomous }) {
    check(validProfileId(id));
    check(['offline', 'codex', 'claude-code', 'dsh'].includes(engine), '未知的执行引擎。');
    check(typeof nativeTeam === 'boolean' && (!nativeTeam || engine !== 'offline'), '离线模拟不能启用原生子 Agent。');
    check(Array.isArray(skills) && skills.length <= 12, '最多声明 12 项能力。');
    return {
        id, name: text(name, 256), engine, instructions: text(instructions, 8192, true),
        skills: [...new Set(skills.map(skill => text(skill, 96)))], ...nativeMode({ nativeTeam }),
        ...profileOptions({ model, subteam, nativeTeam, engine, autonomous }),
    };
}

export function createProfiles({ dataDir, origins, resources, capabilities }) {
    const file = jsonFile(dataDir, 'agents.json');
    let records;
    let summaries;
    const index = items => new Map([...items].map(([id, node]) => [id, describe(node, items)]));
    function summary(profile) {
        return summaries.get(profile.id) ?? describe(profile, records);
    }
    const revision = profile => summary(profile).revision;
    function execution(profile) {
        return executionMode({ ...profile, delegation: summary(profile).delegation });
    }

    async function load() {
        if (records) return;
        const data = await file.read({ version: 1, agents: [] });
        check(data?.version === 1 && Array.isArray(data.agents));
        const items = new Map();
        for (const item of data.agents) {
            check(item && !items.has(item.id) && typeof item.engine === 'string' &&
                typeof item.instructions === 'string' && Array.isArray(item.skills));
            items.set(item.id, fields(item));
        }
        summaries = index(items);
        records = items;
    }
    function get(id) { return records?.get(id); }
    async function write(id, profile) {
        const next = new Map(records);
        if (profile) next.set(id, profile);
        else next.delete(id);
        const nextSummaries = index(next);
        await file.write({ version: 1, agents: [...next.values()] });
        summaries = nextSummaries;
        records = next;
        return profile;
    }
    async function sourceProfile(id) {
        await load();
        if (get(id)) return get(id);
        check(validProfileId(id), '未知的 Agent。');
        const source = (await origins(id)).find(item => item.id === id);
        check(source, '找不到指定的 Agent，请刷新后再试。');
        return fields(source);
    }
    async function resolve(id, expected) {
        const profile = await sourceProfile(id);
        check(expected === undefined || revision(profile) === expected, 'Agent 配置已更新，请刷新后重新选择。');
        return profile;
    }
    async function share(id, expected) {
        const profile = await resolve(id, expected);
        return get(id) ?? await write(id, profile);
    }
    // Only the serial Hub queue can promote an independent identity. Undo a
    // new promotion if its first reference cannot be committed to chats.json.
    async function shareForChat(profile) {
        if (get(profile.id)) return;
        await write(profile.id, profile);
        return async () => {
            if (get(profile.id) === profile) await write(profile.id);
        };
    }
    async function configure(id, input) {
        const existing = await resolve(id);
        check(input.engine === undefined || input.engine === existing.engine, 'Agent 的引擎不能更换，请新建 Agent。');
        check(input.revision === undefined || input.revision === revision(existing), 'Agent 配置已更新，请刷新后重新编辑。');
        return write(id, fields({ ...existing, ...input, id }));
    }
    async function list() {
        await load();
        const result = new Map();
        function add(profile) {
            const item = { ...profile, ...execution(profile), revision: revision(profile),
                shared: records.has(profile.id), chats: [], members: [] };
            result.set(profile.id, item);
            return item;
        }
        for (const profile of records.values()) add(profile);
        for (const { id, name, subteam } of records.values()) {
            for (const child of subteam ?? []) (result.get(child).parents ??= []).push({ id, name });
        }
        for (const source of await origins()) {
            const item = result.get(source.id) ?? add(fields(source));
            const { name, projectId, memberId, projectName, chatId } = source;
            if (chatId) item.chats.push({ id: chatId, name: source.title ?? name });
            else item.members.push({ projectId, memberId, projectName, name });
        }
        return [...result.values()];
    }
    async function handle(input) {
        const { op, id } = input;
        await load();
        if (input.nativeTeam === true) check(capabilities?.nativeTeam && capabilities.acp, '当前宿主未启用原生子 Agent。');
        if (input.autonomous === true) check(capabilities?.autonomous, '当前宿主不支持自主派工。');
        if (input.model || input.subteam?.length) check(capabilities?.subteams, '当前宿主不支持子团队或模型选择。');
        let agentId;
        if (op === 'agent.create') {
            agentId = 'agent/' + randomUUID() + '/profile';
            await write(agentId, fields({ ...input, id: agentId }));
        } else if (op === 'agent.configure') {
            agentId = (await configure(id, input)).id;
        } else if (op === 'agent.remove') {
            check(get(id), '未找到独立 Agent 档案。');
            check(!(await origins()).some(item => item.id === id), '请先移除所有引用此 Agent 的会话和项目岗位。');
            check(![...records.values()].some(item => item.subteam?.includes(id)), '请先从上级 Agent 的子团队中移除此成员。');
            check(!await resources.hasResources(id), '请先解除该 Agent 的技能绑定并删除对应记忆。');
            await write(id);
        } else check(op === 'agent.list', '未知 Agent 操作。');
        return { profiles: await list(), agentId };
    }
    function entries() {
        return [...records.values()].map(({ id, name, engine }) => ({ scope: id, label: name, engine, shared: true }));
    }
    return { load, get, resolve, configure, share, shareForChat, handle, entries, execution, revision };
}
