// 只把 Studio 的项目及岗位转换为本地离线团队。模型、凭据、指令、路径和工具均留在原文件中。
const departments = ['gameplay', 'content', 'technical'];
const encoder = new TextEncoder();
const unsafe = key => key === 'prototype' || Object.hasOwn(Object.prototype, key);

function record(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(unsafe)) {
        throw new Error('Studio 配置中的对象无效或含有保留字段。');
    }
    return value;
}

function identifier(value, scope = false) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(value) ||
        value === '.' || value === '..' || unsafe(value)) {
        throw new Error('标识符须为 1 至 128 位英文字母、数字、点、下划线或短横线，不能使用保留名称。');
    }
    if (scope && (value.length > 64 || !/^[a-zA-Z0-9]/.test(value) || value.endsWith('.'))) {
        throw new Error('团队和岗位标识符限 64 位，须以字母或数字开头，末尾不能是点。');
    }
    return value;
}

function label(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256 ||
        encoder.encode(value).length > 256 || /[\p{Cc}\p{Cs}]/u.test(value)) {
        throw new Error('项目或成员名称不能为空、含控制字符或超过 256 个 UTF-8 字节。');
    }
    return value;
}

function index(items, limit, kind) {
    if (!Array.isArray(items) || !items.length || items.length > limit) {
        throw new Error('Studio ' + kind + '列表须包含 1 至 ' + limit + ' 项。');
    }
    const result = new Map();
    for (const item of items) {
        const id = identifier(record(item).id);
        if (result.has(id)) throw new Error('Studio ' + kind + '标识符重复。');
        result.set(id, item);
    }
    return result;
}

export function studioProjects(input) {
    const projects = index(record(input).projects, 16, '项目');
    return Array.from(projects, ([id, project]) => ({ id, title: label(project.title) }));
}

// 同一岗位可由多个不同成员担任，导入为独立串行步骤，并为原有带编号的岗位保留其标识符。
function nextRole(base, roles, used) {
    if (!used.has(base)) return base;
    for (let n = 2; ; n++) {
        const suffix = '-' + n;
        const key = base.slice(0, 64 - suffix.length) + suffix;
        if (!roles.has(key) && !used.has(key)) return key;
    }
}

export function importStudio(input, projectId, id) {
    identifier(id, true);
    const project = index(record(input).projects, 16, '项目').get(identifier(projectId));
    if (!project) throw new Error('未找到所选的 Studio 项目。');
    if (project.assistantOnly) throw new Error('暂不支持只由项目助理执行的 Studio 项目。');
    const name = label(project.title);
    const agents = index(input.agents, 64, '成员');
    const roles = index(input.roles, 48, '岗位');
    const teams = record(project.teams);
    if (Object.keys(teams).some(key => !departments.includes(key)) ||
        !departments.every(key => Object.hasOwn(teams, key))) {
        throw new Error('Studio 项目需要玩法、内容和技术三个部门。');
    }
    const members = new Set();
    const used = new Set();
    const steps = [];
    for (const department of departments) {
        const team = record(teams[department]);
        const staff = team.staff === undefined ? [] : team.staff;
        if (!Array.isArray(staff)) throw new Error('部门的 staff 字段必须是成员标识符列表。');
        if (steps.length + staff.length + 1 > 8) throw new Error('团队最多支持 8 个串行步骤，请减少成员后再导入。');
        for (const [i, memberId] of [team.producer, ...staff].entries()) {
            const agent = agents.get(identifier(memberId));
            if (!agent) throw new Error('部门引用了成员列表中不存在的成员。');
            if (members.has(memberId)) throw new Error('同一成员不能重复分配到多个步骤。');
            members.add(memberId);
            const base = identifier(agent.role, true);
            const definition = roles.get(base);
            if (!definition || definition.kind !== (i === 0 ? 'producer' : 'worker')) {
                throw new Error('成员岗位缺失或与部门中的制作人、执行成员身份不匹配。');
            }
            const role = nextRole(base, roles, used);
            used.add(role);
            steps.push({
                name: role, role, action: role, decision: 'approved',
                members: [{ id: memberId, label: label(agent.name), engine: 'offline' }],
            });
        }
    }
    return { id, name, steps };
}
