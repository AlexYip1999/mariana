import { createHash, randomUUID } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { directory, jsonFile, readBounded, requireValid, resourceError } from './storage.mjs';

export { ResourceError } from './storage.mjs';

const profiles = [
    ['codex', 'Codex', '.codex'],
    ['claude-code', 'Claude Code', '.claude'],
    ['dsh', 'DSH', '.dsh'],
    ['codemaker', 'CodeMaker', '.codemaker'],
];
const roots = [
    ...profiles.map(([id, , dir]) => [id, dir, 'skills']),
    ['codex', '.codex', 'skills', '.system'],
    ['shared', '.agents', 'skills'],
];
export const contextLimit = 32768;
// Old workflow roles have two segments. Neither a workflow named "chat" nor
// one named "member" can alias a standalone agent or a project member.
export const chatScope = id => 'chat/' + id + '/agent';
export const memberScope = (projectId, id) => 'member/' + projectId + '/' + id;
export const memberIdentity = (projectId, member) => member.agentId ?? memberScope(projectId, member.id);
const decoder = new TextDecoder('utf-8', { fatal: true });
const byteCount = text => Buffer.byteLength(text, 'utf8');
const safeName = value => typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value) && !value.endsWith('.');

function checkRole(role) {
    requireValid(typeof role === 'string' && role.length <= 129 && role.split('/').every(safeName),
        'Invalid resource scope');
}

async function scan(home, selected) {
    const skills = new Map();
    let entries = 0;
    let files = 0;
    for (const [terminal, ...parts] of roots) {
        const root = path.join(home, ...parts);
        if (!await directory(root).catch(() => false)) continue;
        const dir = await opendir(root).catch(() => null);
        if (!dir) continue;
        for await (const entry of dir) {
            requireValid(++entries <= 2048, 'Too many skill directories');
            if (!entry.isDirectory() || entry.isSymbolicLink() || !safeName(entry.name)) continue;
            const id = entry.name.toLowerCase();
            if (selected && !selected.has(id)) continue;
            requireValid(++files <= 512, 'Too many skill files');
            const file = path.join(root, entry.name, 'SKILL.md');
            const bytes = await readBounded(file, contextLimit).catch(() => null);
            if (!bytes?.length) continue;
            let text;
            try {
                text = decoder.decode(bytes);
            } catch {
                continue;
            }
            if (!text.trim() || text.includes('\0')) continue;
            const hash = createHash('sha256').update(bytes).digest('hex');
            const skill = skills.get(id) ?? {
                id, name: entry.name, terminals: [], different: false, hash, text: selected ? text : undefined,
            };
            if (skill.hash !== hash) skill.different = true;
            if (!skill.terminals.includes(terminal)) skill.terminals.push(terminal);
            skills.set(id, skill);
        }
    }
    return skills;
}

function checkText(text) {
    requireValid(typeof text === 'string' && text.trim() && !text.includes('\0') && byteCount(text) <= 2048,
        'Memory must contain 1 to 2048 UTF-8 bytes');
}

export function roleContext({ skills, memories }) {
    return [
        ...skills.map(skill => 'Skill ' + skill.id + '\n' + skill.text),
        ...memories.map(text => 'Memory\n' + text),
    ].join('\n\n');
}

// Only call this on the transient native command after verifying the approval.
// Multiple orders assigned to one agent share the exact same pinned content.
// Resolve all descendants together with their supervisors. Check all pins
// before writing any endpoint context or starting the first engine.
export async function teamContexts(resources, targets, scopes, expectedRevision) {
    const children = targets.flatMap(t => (t.subteam ?? []).flatMap(child => [child, ...(child.subteam ?? [])]));
    const data = await resources.contexts([...scopes, ...children.map(child => child.agentId)], expectedRevision);
    for (const child of children) child.context = data.get(child.agentId);
    return data;
}

export async function attachMemberContext(resources, project, targets, expectedRevision) {
    const external = targets.filter(m => m.engine !== 'offline');
    if (!external.length) return;
    // Resolve local seat IDs against the approved roster. The native command
    // receives only the selected materials, and child identifiers for their receipts.
    const scopes = external.map(target => {
        const member = project.members.find(m => m.id === (target.memberId ?? target.id));
        requireValid(member && member.engine === target.engine, '找不到对应的项目岗位，请重新确认。');
        return memberIdentity(project.id, member);
    });
    const contexts = await teamContexts(resources, external, scopes, expectedRevision);
    for (const [i, target] of external.entries()) target.context = contexts.get(scopes[i]);
}

// Commit to all remembered text and pinned skill hashes without publishing the
// individual hashes. The inventory and dispatch both use the same decoded state.
function contextRevision({ memories, bindings }) {
    return createHash('sha256').update(JSON.stringify([memories, [...bindings]])).digest('base64url');
}

function checkContext(state, role) {
    const memories = state.memories.filter(item => item.scope === role).map(item => item.text);
    const refs = state.bindings.get(role) ?? [];
    const labels = roleContext({ skills: refs.map(({ id }) => ({ id, text: '' })), memories });
    const length = refs.reduce((total, skill) => total + skill.bytes, byteCount(labels));
    requireValid(length <= contextLimit, '角色资料含标题和分隔符不能超过 32 KiB。');
}

function decodeState(data) {
    if (data === undefined) return { memories: [], bindings: new Map() };
    requireValid(data.version === 1 && Array.isArray(data.memories) && data.memories.length <= 128 &&
        data.bindings && typeof data.bindings === 'object' && !Array.isArray(data.bindings), 'Invalid resource state');
    const memories = data.memories.map(({ id, scope, text, createdAt }) => {
        checkRole(scope);
        checkText(text);
        requireValid(safeName(id) && typeof createdAt === 'string' && !Number.isNaN(Date.parse(createdAt)),
            'Invalid memory record');
        return { id, scope, text, createdAt };
    });
    const bindings = new Map(Object.entries(data.bindings));
    for (const [role, refs] of bindings) {
        checkRole(role);
        requireValid(Array.isArray(refs) && refs.length <= 8 && refs.every(ref =>
            safeName(ref.id) && /^[a-f0-9]{64}$/.test(ref.hash) && Number.isInteger(ref.bytes) &&
            ref.bytes > 0 && ref.bytes <= contextLimit), 'Invalid skill binding');
    }
    return { memories, bindings };
}

export function createResources({ home, dataDir }) {
    requireValid(path.isAbsolute(home) && path.isAbsolute(dataDir), 'Resource directories must be absolute');
    home = path.normalize(home);
    dataDir = path.normalize(dataDir);
    for (const [, profile] of roots) {
        const relative = path.relative(path.join(home, profile), dataDir);
        requireValid(path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep),
            'Hub data cannot be stored in a terminal profile');
    }
    const file = jsonFile(dataDir, 'resources.json');
    const save = ({ memories, bindings }) =>
        file.write({ version: 1, memories, bindings: Object.fromEntries(bindings) });

    // Serialize read-modify-write operations in this Hub. Never expose OS errors with private paths.
    let tail = Promise.resolve();
    function access(action) {
        const operation = tail.then(async () => action(decodeState(await file.read()))).catch(resourceError);
        tail = operation.catch(() => {});
        return operation;
    }

    async function resolve(state, roles, strict) {
        const ids = new Set();
        for (const role of roles) {
            checkRole(role);
            checkContext(state, role);
            for (const ref of state.bindings.get(role) ?? []) ids.add(ref.id);
        }
        const available = ids.size ? await scan(home, ids) : new Map();
        const result = new Map();
        for (const role of roles) {
            const memories = state.memories.filter(item => item.scope === role).map(item => item.text);
            const skills = [];
            for (const { id, hash, bytes } of state.bindings.get(role) ?? []) {
                const skill = available.get(id);
                if (skill && !skill.different && skill.hash === hash && byteCount(skill.text) === bytes) {
                    skills.push({ id, text: skill.text });
                } else requireValid(!strict, '已绑定的技能有变化，请检查后重新保存。');
            }
            result.set(role, { skills, memories });
        }
        return result;
    }

    return {
        inventory: () => access(async state => {
            const skills = [...(await scan(home)).values()]
                .map(({ id, name, terminals, different }) => ({ id, name, terminals, different }))
                .sort((a, b) => a.id.localeCompare(b.id, 'en'));
            const terminals = [{ id: 'offline', label: 'Mariana', installed: true, skillCount: 0 }];
            for (const [id, label, dir] of profiles) {
                const installed = await directory(path.join(home, dir)).catch(() => false);
                terminals.push({ id, label, installed, skillCount: skills.filter(s => s.terminals.includes(id)).length });
            }
            return {
                terminals, skills, memories: state.memories, contextRevision: contextRevision(state),
                bindings: Object.fromEntries([...state.bindings].map(([role, refs]) => [role, refs.map(ref => ref.id)])),
            };
        }),
        saveMemory: input => access(async state => {
            const { scope, text } = input ?? {};
            checkRole(scope);
            checkText(text);
            requireValid(state.memories.length < 128, 'Memory capacity reached');
            state.memories.push({ id: randomUUID(), scope, text: text.trim(), createdAt: new Date().toISOString() });
            checkContext(state, scope);
            await save(state);
        }),
        deleteMemory: (input, verifyOwner) => access(async state => {
            const index = state.memories.findIndex(item => item.id === input?.id);
            requireValid(index >= 0, 'Unknown memory');
            const scope = state.memories[index].scope;
            requireValid(input.scope === undefined || input.scope === scope, '记忆不属于所选角色。');
            await verifyOwner?.(scope);
            state.memories.splice(index, 1);
            await save(state);
        }),
        setBindings: input => access(async state => {
            const { role, skills } = input ?? {};
            checkRole(role);
            requireValid(Array.isArray(skills) && skills.length <= 8 && skills.every(safeName) &&
                new Set(skills).size === skills.length, 'Expected at most 8 distinct skill IDs');
            if (skills.length) {
                const available = await scan(home, new Set(skills));
                state.bindings.set(role, skills.map(id => {
                    const skill = available.get(id);
                    requireValid(skill && !skill.different, 'Skill missing or conflicting across terminals');
                    return { id, hash: skill.hash, bytes: byteCount(skill.text) };
                }));
            } else {
                state.bindings.delete(role);
            }
            checkContext(state, role);
            await save(state);
        }),
        hasResources: role => access(async state =>
            !!state.bindings.get(role)?.length || state.memories.some(item => item.scope === role)),
        context: input => access(async state => (await resolve(state, [input?.role], false)).get(input?.role)),
        // Verify every selected skill before dispatching any part of the request.
        contexts: (roles, expectedRevision) => access(async state => {
            requireValid(expectedRevision === undefined || expectedRevision === contextRevision(state),
                '技能或记忆已变化，请重新确认本次发送的资料。');
            const resolved = await resolve(state, new Set(roles), true);
            return new Map([...resolved].map(([role, data]) => [role, roleContext(data)]));
        }),
    };
}
