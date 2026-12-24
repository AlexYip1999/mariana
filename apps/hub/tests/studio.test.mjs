import assert from 'node:assert/strict';
import test from 'node:test';
import { importStudio, studioProjects } from '../public/studio.mjs';

function sample() {
    const teams = {
        technical: { producer: 'tech', staff: ['dev', 'qa'] },
        content: { producer: 'artist' },
        gameplay: { producer: 'director' },
    };
    return {
        model: { apiKeyEnv: 'PRIVATE_KEY' },
        projects: [
            { id: 'one', title: '甲', teams, root: 'PRIVATE_ROOT' },
            { id: 'two', title: '乙', teams },
        ],
        agents: [
            { id: 'director', name: '策划', role: 'lead', credentialEnv: 'PRIVATE_TOKEN' },
            { id: 'artist', name: '内容', role: 'lead' },
            { id: 'tech', name: '技术', role: 'lead-2' },
            { id: 'dev', name: '程序员', role: 'dev-role', engine: 'dsh' },
            { id: 'qa', name: '测试员', role: 'qa-role' },
        ],
        roles: [
            { id: 'lead', kind: 'producer', instructions: 'PRIVATE_PROMPT' },
            { id: 'lead-2', kind: 'producer' },
            { id: 'dev-role', kind: 'worker', tools: ['PRIVATE_TOOL'] },
            { id: 'qa-role', kind: 'worker', skills: ['PRIVATE_SKILL'] },
        ],
    };
}

test('Studio preview and import preserve department order and only project safe, offline fields', () => {
    const input = sample();
    const copy = structuredClone(input);
    assert.deepEqual(studioProjects(input), [{ id: 'one', title: '甲' }, { id: 'two', title: '乙' }]);
    const team = importStudio(input, 'two', 'studio');
    const roleIds = ['lead', 'lead-3', 'lead-2', 'dev-role', 'qa-role'];
    assert.deepEqual(team, {
        id: 'studio', name: '乙',
        steps: roleIds.map((role, i) => ({
            name: role, role, action: role, decision: 'approved',
            members: [{ id: input.agents[i].id, label: input.agents[i].name, engine: 'offline' }],
        })),
    });
    assert.deepEqual(input, copy);
    assert.deepEqual(importStudio(input, 'two', 'studio'), team);
});

test('eight steps are preserved, duplicate role suffixes fit resource scopes and a ninth step is rejected', () => {
    const input = sample();
    const role = 'x'.repeat(64);
    input.roles.push({ id: role, kind: 'worker' });
    function add(id) {
        input.agents.push({ id, name: id, role });
        input.projects[0].teams.technical.staff.push(id);
    }
    ['a', 'b', 'c'].forEach(add);
    const { steps } = importStudio(input, 'one', 'demo');
    assert.equal(steps.length, 8);
    assert.equal(new Set(steps.map(s => s.role)).size, 8);
    for (const step of steps) assert.ok(step.role.length <= 64);
    add('d');
    assert.throws(() => importStudio(input, 'one', 'demo'), /8 个串行步骤/);
});

test('unknown projects, bad team membership and malformed references fail without dropping positions', () => {
    assert.throws(() => importStudio(sample(), 'missing', 'demo'), /未找到/);
    for (const alter of [
        x => x.projects.push(x.projects[0]),
        x => x.roles.push(x.roles[0]),
        x => x.agents.push(x.agents[0]),
        x => x.projects[0].assistantOnly = true,
        x => delete x.projects[0].teams.content,
        x => x.projects[0].teams.content.staff = 'dev',
        x => x.projects[0].teams.technical.staff.push('dev'),
        x => x.projects[0].teams.technical.staff.push('missing'),
        x => x.agents[0].role = 'missing',
        x => x.roles[0].kind = 'worker',
        x => x.agents[1].name = '字'.repeat(86),
        x => x.projects[0].title = ' ',
        x => x.roles[0].id = x.agents[0].role = 'x'.repeat(65),
    ]) {
        const input = sample();
        alter(input);
        assert.throws(() => importStudio(input, 'one', 'demo'), /[\p{Script=Han}]/u);
    }
});

test('rejects unsafe keys, inherited project data and invalid ID syntax', () => {
    for (const id of ['constructor', '__proto__', 'prototype', 'toString', '../x', ' x', '.bad', 'x.', 'x'.repeat(65)]) {
        assert.throws(() => importStudio(sample(), 'one', id));
    }
    for (const input of [null, [], Object.create(sample()), { projects: [] },
        JSON.parse('{"projects":[{"id":"test","title":"测试","__proto__":{}}]}')]) {
        assert.throws(() => studioProjects(input), /[\p{Script=Han}]/u);
    }
    const input = sample();
    input.projects[0].teams.technical.staff[0] = 'constructor';
    assert.throws(() => importStudio(input, 'one', 'demo'));
});
