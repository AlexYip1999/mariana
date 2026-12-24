import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestError } from '../native.mjs';
import { buildRoster, makePrompt, parsePlan, planLocal } from '../planner.mjs';

const seat = (id, name, skills = [], instructions = '') => ({ id, name, skills, instructions, engine: 'offline' });
const project = {
    id: 'game',
    groups: [
        { id: 'game', name: '新项目', parentId: null, memberIds: ['lead', 'writer'] },
        { id: 'eng', name: '技术组', parentId: 'game', memberIds: ['dev'] },
        { id: 'content', name: '内容组', parentId: 'game', memberIds: ['writer'] },
        { id: 'qa', name: '质量组', parentId: 'eng', memberIds: ['qa'] },
    ],
    members: [
        seat('lead', '项目助理', ['汇报'], '规划并协调'),
        seat('dev', '开发工程师', ['功能开发', '编程'], 'PRIVATE_DEV'),
        seat('qa', '测试员', ['测试', '验收']),
        seat('writer', '文案编辑', ['文案', '撰写'], 'PRIVATE_WRITER'),
    ],
};
const roster = buildRoster(project, 'game');
const text = '并行开发战斗回放功能和撰写回放说明，然后测试战斗回放';
const options = { roster, text, leadId: 'lead' };
const ids = steps => steps.map(step => step.memberId);

test('planner retains distinct group memberships and does not inherit a sibling or ancestor', () => {
    assert.deepEqual(roster.map(s => [s.groupId, s.memberId]), [
        ['game', 'lead'], ['game', 'writer'], ['eng', 'dev'], ['qa', 'qa'], ['content', 'writer'],
    ]);
    const subtree = buildRoster(project, 'eng');
    assert.deepEqual(subtree.map(s => s.memberId), ['dev', 'qa']);
    const writing = planLocal({ ...options, text: '请内容组撰写版本更新文案' });
    assert.equal(writing[0].groupId, 'content');
    assert.throws(() => parsePlan(JSON.stringify({ steps: writing }), subtree), RequestError);
    assert.throws(() => buildRoster(project, 'missing'), RequestError);
    assert.throws(() => planLocal({ ...options, roster: [] }), RequestError);
});

test('local assistant uses skills and builds an independent pair with dependent verification', () => {
    const steps = planLocal(options);
    assert.deepEqual(ids(steps), ['dev', 'writer', 'qa']);
    assert.deepEqual(steps.map(s => s.id), ['D1', 'D2', 'D3']);
    assert.deepEqual(steps.map(s => s.after), [[], [], ['D1', 'D2']]);
    assert.match(steps[0].goal, /开发战斗回放/);
    assert.match(steps[1].reason, /技能/);
    assert.match(steps[2].acceptance, /边界条件/);
    assert.doesNotMatch(JSON.stringify(steps), /PRIVATE/);
    assert.deepEqual(planLocal(options), steps);
    const english = planLocal({ ...options, text: 'Develop a feature and write a guide in parallel, then test it' });
    assert.deepEqual(ids(english), ['dev', 'writer', 'qa']);
    assert.deepEqual(english[2].after, ['D1', 'D2']);
});

test('each order has its own dependency and one member may receive more than one order', () => {
    const steps = planLocal({ ...options, text: '先开发检索，随后测试检索，最后修复缺陷' });
    assert.deepEqual(ids(steps), ['dev', 'qa', 'dev']);
    assert.deepEqual(steps.map(s => s.after), [[], ['D1'], ['D2']]);
    assert.throws(() => planLocal({ ...options, text: Array(9).fill('测试').join('然后') }), RequestError);
    const fallback = planLocal({ ...options, text: '进行天体观测' });
    assert.deepEqual(ids(fallback), ['lead']);
    assert.match(fallback[0].reason, /未匹配/);
});

test('an implementation can include a distinct reviewer without overriding explicit scope', () => {
    const steps = planLocal({ ...options, text: '开发战斗回放功能' });
    assert.deepEqual(ids(steps), ['dev', 'qa']);
    assert.deepEqual(steps[1].after, ['D1']);
    for (const text of ['只需开发战斗回放功能', '请技术组开发战斗回放功能']) {
        assert.deepEqual(ids(planLocal({ ...options, text })), ['dev']);
    }
    const long = planLocal({ ...options, text: '开发战斗回放功能' + '按说明验收'.repeat(200) });
    assert.ok(Buffer.byteLength(long[0].goal) <= 1024);
    assert.match(long[0].goal, /原始任务/);
});

test('parallel work can follow an earlier task and feed a final check', () => {
    const steps = planLocal({ ...options, text: '先汇报现状，再并行开发功能并撰写说明，最后验收' });
    assert.deepEqual(ids(steps), ['lead', 'dev', 'writer', 'qa']);
    assert.deepEqual(steps.map(s => s.after), [[], ['D1'], ['D1'], ['D2', 'D3']]);
});

test('role instructions support old rosters and custom skills influence unique seat selection', () => {
    const roster = buildRoster({
        groups: [{ id: 'g', name: '本组', memberIds: ['lead', 'a', 'b'] }],
        members: [seat('lead', '助理'), { id: 'a', name: 'A', instructions: '负责法律校对 PRIVATE' },
            seat('b', 'B', ['声学建模'])],
    }, 'g');
    const plan = planLocal({ ...options, roster, text: '先完成声学建模，最后进行法律校对' });
    assert.deepEqual(ids(plan), ['b', 'a']);
    assert.doesNotMatch(JSON.stringify(plan), /PRIVATE/);
});

test('correction requests reach the new plan and its acceptance conditions', () => {
    const feedback = '补充极端输入测试';
    const revised = planLocal({ ...options, feedback });
    assert.deepEqual(revised.at(-1).after, ['D3']);
    assert.equal(revised.at(-1).memberId, 'qa');
    assert.match(revised.at(-1).reason, /反馈/);
    assert.ok(revised.at(-1).acceptance.includes(feedback));
    assert.ok(makePrompt({ ...options, feedback }).includes(feedback));
});

test('revisions preserve prior dependencies and transfer a named order within scope without past deliveries', () => {
    const original = planLocal(options);
    const prior = planLocal({ ...options, prior: original, feedback: '补充极端输入测试' });
    prior[3].result = 'PRIVATE_RESULT';
    prior[3].status = 'succeeded';
    const request = { ...options, prior, feedback: '将 D4 改派给 开发工程师' };
    const updated = planLocal(request);
    assert.equal(updated[3].memberId, 'dev');
    assert.equal(prior[3].memberId, 'qa');
    assert.deepEqual(updated[3].after, ['D3']);
    assert.equal(updated[3].goal, '补充极端输入测试');
    assert.deepEqual(updated.slice(0, 3), original);
    const prompt = makePrompt(request);
    assert.ok(prompt.includes('补充极端输入测试'));
    assert.doesNotMatch(prompt + JSON.stringify(updated), /PRIVATE|succeeded/);
    assert.throws(() => planLocal({ ...request, feedback: 'D4 改派给其他组成员' }), RequestError);
    assert.throws(() => planLocal({ ...request, feedback: 'D5 交给测试员' }), RequestError);
});

test('local rework replaces the previous note and preserves criteria even with eight orders', () => {
    const request = { ...options, text: Array(8).fill('测试战斗回放').join('然后') };
    const original = planLocal(request);
    let prior = original;
    for (let i = 0; i < 10; i++) {
        const feedback = '第' + i + '轮' + '请核对'.repeat(20);
        prior = planLocal({ ...request, prior, feedback });
        assert.equal(prior.length, 8);
        for (const [index, step] of prior.entries()) {
            assert.ok(step.acceptance.includes(original[index].acceptance));
            assert.ok(step.acceptance.includes(feedback));
            assert.equal(step.acceptance.split('请核对').length - 1, 20);
            assert.deepEqual(step.after, original[index].after);
        }
    }
    const feedback = '补充' + '核'.repeat(680) + '!!';
    assert.equal(Buffer.byteLength(feedback), 2048);
    const revised = planLocal({ ...request, prior, feedback });
    assert.equal(revised.length, 8);
    assert.ok(revised.every(s => s.acceptance.includes(feedback) && !s.acceptance.includes('请核对')));
    assert.throws(() => planLocal({ ...request, prior, feedback: feedback + '!' }), RequestError);
    const changed = planLocal({ ...request, prior: revised, feedback: 'D3 改派给开发工程师' });
    assert.equal(changed[2].memberId, 'dev');
    assert.equal(changed[2].acceptance, revised[2].acceptance);
    assert.deepEqual(changed[2].after, revised[2].after);
});

test('editing a criterion does not append a new order or lose the visible change in an external replan', () => {
    const prior = planLocal(options);
    const changed = planLocal({ ...options, prior, feedback: '修改截止时间为周三' });
    assert.equal(changed.length, prior.length);
    const second = planLocal({ ...options, prior: changed, feedback: '截止时间改为周六' });
    assert.equal(second.length, prior.length);
    assert.ok(second.every(s => s.acceptance.includes('周六') && !s.acceptance.includes('周三')));
    const prompt = makePrompt({ ...options, prior: second, feedback: '请检查交付时间' });
    assert.match(prompt, /周六/);
    assert.doesNotMatch(prompt, /周三|PRIVATE/);
});

test('replanning refreshes skill matches, while explicit transfers stay assigned', () => {
    const text = '声学建模然后测试回放';
    const old = roster.map(s => s.memberId === 'dev' ? { ...s, skills: ['声学建模'] } : s);
    const current = roster.map(s => s.memberId === 'writer' ? { ...s, skills: ['声学建模'] } : s);
    const prior = planLocal({ ...options, roster: old, text });
    assert.deepEqual(ids(prior), ['dev', 'qa']);
    const updated = planLocal({ ...options, roster: current, text, prior, feedback: '根据最新岗位能力重新选人' });
    assert.deepEqual(ids(updated), ['writer', 'qa']);
    assert.equal(updated[0].groupId, 'game');
    assert.match(updated[0].reason, /声学建模/);
    assert.deepEqual(updated[1].after, ['D1']);
    const moved = planLocal({ ...options, roster: current, text, prior: updated, feedback: 'D1 改派给项目助理' });
    const next = planLocal({ ...options, roster: current, text, prior: moved, feedback: '核对数字' });
    assert.deepEqual(ids(next), ['lead', 'qa']);
    assert.doesNotMatch(next[0].reason, /声学建模/);
});

test('only planner guidance and public scoped capabilities are included in a bounded external prompt', () => {
    const prompt = makePrompt(options);
    assert.ok(Buffer.byteLength(prompt) <= 8192);
    assert.match(prompt, /规划并协调/);
    assert.match(prompt, /撰写/);
    assert.match(prompt, /evidence/);
    assert.doesNotMatch(prompt, /PRIVATE/);
    assert.ok(!prompt.includes(text)); // The original objective already travels in artifact.
    assert.throws(() => makePrompt({ ...options, feedback: '大'.repeat(2725) }), RequestError);
    assert.throws(() => makePrompt({ ...options, roster: [] }), RequestError);
});

test('external proposals accept only scoped, canonical, acyclic, bounded work orders', () => {
    const original = planLocal(options);
    original[2].reason = '检查 JSON 示例中的 "name": "value" 字段';
    const encoded = JSON.stringify({ steps: original });
    assert.deepEqual(parsePlan(encoded, roster), original);
    for (const patch of [
        { id: 'D8' }, { after: ['D3'] }, { after: ['D1', 'D1'] }, { after: ['D4'] },
        { after: 1 }, { memberId: 'lead' }, { groupId: 'content' }, { engine: 'codex' },
        { instructions: '' }, { reason: ' '.repeat(40) }, { goal: '测'.repeat(342) },
        { reason: 'x'.repeat(513) }, { acceptance: 'x'.repeat(1025) }, { goal: 'x\0y' },
    ]) {
        const steps = structuredClone(original);
        Object.assign(steps[2], patch);
        assert.throws(() => parsePlan(JSON.stringify({ steps }), roster), RequestError);
    }
    for (const invalid of [
        'prelude ' + encoded, '{}', 'null', '[]', '{"steps":[]}', encoded.slice(1),
        JSON.stringify({ steps: original, notes: 'ok' }), encoded.replace('"steps":', '"steps":[],"steps":'),
        encoded.replace('"id":"D1"', '"id":"D8","id":"D1"'),
    ]) assert.throws(() => parsePlan(invalid, roster), RequestError);
});
