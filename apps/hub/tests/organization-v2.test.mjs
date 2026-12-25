import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createArtifactStore } from '../artifacts.mjs';
import { createVerifierRegistry } from '../verifiers.mjs';
import { stampVerification, validProof, verifyDelivery } from '../delivery.mjs';
import {
    assignNodeIds,
    computeReworkScope,
    contractDigest,
    filterHandoffPayload,
    parsePlanV2,
} from '../organization-v2.mjs';

test('schemaVersion 2 validates strategy, clarification, field handoff exports and rejects unauthorized fields or forged nodeIds', () => {
    const verifiers = createVerifierRegistry();
    const roster = [
        { memberId: 'analyst', groupId: 'g1', name: '分析师', skills: ['分析'] },
        { memberId: 'designer', groupId: 'g1', name: '设计', skills: ['封面'] },
        { memberId: 'editor', groupId: 'g1', name: '编辑', skills: ['汇总'] },
    ];

    // Clarification returns zero steps.
    const clarify = parsePlanV2(JSON.stringify({
        schemaVersion: 2, kind: 'clarification', rationale: '缺少币种', questions: ['结算币种是人民币还是美元？'],
    }), roster, verifiers);
    assert.equal(clarify.strategy, 'clarification_required');
    assert.deepEqual(clarify.steps, []);

    // Valid monthly report plan with explicit inputs/deliverable/exports/verifier.
    const plan = parsePlanV2(JSON.stringify({
        schemaVersion: 2,
        kind: 'plan',
        strategy: 'staged_dag',
        rationale: '分析师与设计可并行，编辑汇总后由一致性验收器核查',
        sharedContract: { id: 'monthly', version: '1', content: 'currency=CNY' },
        steps: [
            {
                id: 'D1', memberId: 'analyst', groupId: 'g1', goal: '算销售额', acceptance: '输出金额与币种', reason: '专长', after: [],
                deliverable: { kind: 'data', schema: 'sales@1', fields: ['amount', 'currency', 'internalNote'] },
                exports: [{ to: 'D3', fields: ['amount', 'currency'] }],
            },
            {
                id: 'D2', memberId: 'designer', groupId: 'g1', goal: '做封面', acceptance: '输出封面引用', reason: '专长', after: [],
                deliverable: { kind: 'artifact', schema: 'cover@1', fields: ['coverRef'] },
                exports: [{ to: 'D3', fields: ['coverRef'] }],
            },
            {
                id: 'D3', memberId: 'editor', groupId: 'g1', goal: '汇总月报', acceptance: '一致', reason: '专长', after: ['D1', 'D2'],
                inputs: [
                    { from: 'D1', schema: 'sales@1', fields: ['amount', 'currency'] },
                    { from: 'D2', schema: 'cover@1', fields: ['coverRef'] },
                ],
                deliverable: { kind: 'report', schema: 'monthly-report@1', fields: ['amount', 'currency', 'coverRef'] },
                verifier: { id: 'monthly-report-consistency', version: '1' },
            },
        ],
    }), roster, verifiers);
    assert.equal(plan.steps.length, 3);
    assert.deepEqual(plan.steps.map(step => Boolean(step.humanGate)), [true, true, false]);
    assert.ok(plan.sharedContract.digest);

    // Same version but changed content changes digest.
    assert.notEqual(
        contractDigest({ id: 'monthly', version: '1', content: 'currency=CNY' }),
        contractDigest({ id: 'monthly', version: '1', content: 'currency=USD' }),
    );

    // Downstream requesting unexported field (internalNote) is blocked before dispatch.
    assert.throws(() => parsePlanV2(JSON.stringify({
        schemaVersion: 2, kind: 'plan', strategy: 'staged_dag', rationale: 'test',
        steps: [
            {
                id: 'D1', memberId: 'analyst', groupId: 'g1', goal: 'g', acceptance: 'a', reason: 'r', after: [],
                deliverable: { kind: 'data', schema: 'sales@1', fields: ['amount', 'internalNote'] },
                exports: [{ to: 'D2', fields: ['amount'] }],
            },
            {
                id: 'D2', memberId: 'editor', groupId: 'g1', goal: 'g', acceptance: 'a', reason: 'r', after: ['D1'],
                inputs: [{ from: 'D1', schema: 'sales@1', fields: ['internalNote'] }],
            },
        ],
    }), roster, verifiers), /未获上游 D1 转交授权/);

    // Forged nodeId rejected.
    assert.throws(() => assignNodeIds([{ id: 'D1', nodeId: 'forged', memberId: 'analyst', groupId: 'g1', goal: 'g' }]),
        /nodeId/);

    // Field filtering strips unauthorized fields at handoff.
    const filtered = filterHandoffPayload(JSON.stringify({ amount: 120, currency: 'CNY', secret: 'NO' }), ['amount', 'currency']);
    assert.deepEqual(filtered, { amount: 120, currency: 'CNY' });
});

test('V2 does not turn text or structural receipts into business proof, including old snapshots', async () => {
    const registry = createVerifierRegistry().forProject('demo');
    for (const verifier of [undefined, { id: 'schema-fields', version: '1' }]) {
        const step = { id: 'D1', nodeId: 'node1', attemptId: 'attempt1', configDigest: 'config1',
            goal: '计算 2+2', acceptance: '结果必须等于 4', after: [], verifier, result: '{"answer":5}' };
        const task = { schemaVersion: 2, rootTaskId: 'root1', planId: 'plan1', steps: [step] };
        await verifyDelivery(registry, null, {}, task, step, step.result);
        assert.equal(step.status, 'waiting_review');
        assert.equal(step.verification.status, 'waiting');
        assert.equal(validProof(task, step, step.result), false);
        stampVerification(task, step, { status: 'passed', verifierId: verifier?.id ?? 'text', verifierVersion: '1' }, step.result);
        assert.equal(validProof(task, step, step.result), false);
    }
});

test('partial rework computes transitive downstream impact and reuses unaffected verified branches', () => {
    const steps = assignNodeIds([
        { id: 'D1', memberId: 'analyst', groupId: 'g1', engine: 'offline', goal: '销售额', acceptance: 'a', after: [] },
        { id: 'D2', memberId: 'designer', groupId: 'g1', engine: 'offline', goal: '封面', acceptance: 'a', after: [] },
        { id: 'D3', memberId: 'editor', groupId: 'g1', engine: 'offline', goal: '汇总', acceptance: 'a', after: ['D1', 'D2'] },
        { id: 'D4', memberId: 'qa', groupId: 'g1', engine: 'offline', goal: '核查', acceptance: 'a', after: ['D3'] },
    ]).map(s => ({ ...s, status: 'succeeded', result: 'ok:' + s.id, verification: { status: 'passed' } }));

    // Case 1: D1 amount fixed -> D1, D3, D4 rerun; D2 reused.
    const case1 = computeReworkScope({ steps, targetIds: ['D1'], priorSteps: steps });
    assert.deepEqual(case1.rerunIds, ['D1', 'D3', 'D4']);
    assert.deepEqual(case1.reusedIds, ['D2']);

    // Case 2: Only D2 cover rejected -> D2, D3, D4 rerun; D1 reused.
    const case2 = computeReworkScope({ steps, targetIds: ['D2'], priorSteps: steps });
    assert.deepEqual(case2.rerunIds, ['D2', 'D3', 'D4']);
    assert.deepEqual(case2.reusedIds, ['D1']);

    // Case 3: Contract changed -> all steps invalidated.
    const case3 = computeReworkScope({ steps, targetIds: ['D1'], priorSteps: steps, contractChanged: true });
    assert.deepEqual(case3.rerunIds, ['D1', 'D2', 'D3', 'D4']);
    assert.deepEqual(case3.reusedIds, []);
});

test('artifact store enforces per-artifact, per-project, global quotas, 80% warning, scope checks and 24h orphan retention', async t => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-artifacts-')));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    let clock = 1_000_000;
    const store = createArtifactStore({
        dataDir: dir,
        maxArtifactBytes: 100,
        maxProjectBytes: 150,
        maxGlobalBytes: 200,
        orphanRetentionMs: 24 * 60 * 60 * 1000,
        now: () => clock,
    });

    // Reject 1 byte over per-artifact limit.
    await assert.rejects(store.put({
        projectId: 'p1', rootTaskId: 'r1', planId: 'pl1', nodeId: 'n1', attemptId: 'a1',
        content: 'x'.repeat(101),
    }), /上限/);

    // Accept exact limit and trigger warning when >= 80% of project quota.
    const first = await store.put({
        projectId: 'p1', rootTaskId: 'r1', planId: 'pl1', nodeId: 'n1', attemptId: 'a1',
        content: 'a'.repeat(100),
    });
    assert.equal(first.bytes, 100);
    assert.equal(first.projectWarning, false);

    const second = await store.put({
        projectId: 'p1', rootTaskId: 'r1', planId: 'pl1', nodeId: 'n2', attemptId: 'a2',
        content: 'b'.repeat(30),
    });
    assert.equal(second.projectWarning, true); // 130 / 150 >= 0.8

    // Cross-project read is denied.
    await assert.rejects(store.get(first.artifactRef, { projectId: 'p2' }), /越权/);
    const loaded = await store.get(first.artifactRef, { projectId: 'p1', rootTaskId: 'r1' });
    assert.equal(loaded.content, 'a'.repeat(100));

    // Orphan retention: release project, sweep before 24h keeps blobs, after 24h removes them.
    await store.releaseProject('p1');
    assert.deepEqual((await store.sweep()).removed, []);
    clock += 24 * 60 * 60 * 1000;
    const swept = await store.sweep();
    assert.equal(swept.removed.length, 2);
});

test('sandboxed pure-compute verifier executes deterministically, enforces timeout, isolates globals and hides blind failures', async () => {
    const verifiers = createVerifierRegistry();
    verifiers.register({
        id: 'release-check',
        version: '1',
        timeoutMs: 500,
        source: `
            function verify(input) {
                const list = JSON.parse(input.payload);
                const ok = Array.isArray(list) && list.every(n => typeof n === 'number' && n > 0);
                return { passed: ok, publicFailures: ok ? [] : ['存在非正数编号'] };
            }
        `,
        blindCases: [{ payload: '[10, 20]', upstream: { secret: 'BLIND_ONLY' }, expectPass: true }],
    });

    const pass = await verifiers.execute({ id: 'release-check', version: '1', payload: '[1, 2, 3]' });
    assert.equal(pass.status, 'passed', pass.error);

    const fail = await verifiers.execute({ id: 'release-check', version: '1', payload: '[1, -5]' });
    assert.equal(fail.status, 'failed');
    assert.match(fail.publicFailures[0], /非正数/);

    // Infinite loop times out as execution error (not business failure).
    verifiers.register({
        id: 'hang-check',
        version: '1',
        timeoutMs: 50,
        source: 'function verify() { while (true) {} }',
    });
    const hung = await verifiers.execute({ id: 'hang-check', version: '1', payload: '{}' });
    assert.equal(hung.status, 'error');
    assert.match(hung.error, /超时/);

    // Unregistered verifier returns error.
    const unknown = await verifiers.execute({ id: 'not-registered', version: '1', payload: '{}' });
    assert.equal(unknown.status, 'error');

    verifiers.register({ id: 'blind-check', source: 'function verify() { return { passed: true }; }',
        blindCases: [{ payload: 'BLIND_ONLY', expectPass: false }] });
    const blind = await verifiers.execute({ id: 'blind-check', payload: '{}' });
    assert.equal(blind.status, 'failed');
    assert.doesNotMatch(JSON.stringify(blind), /BLIND_ONLY/);

    verifiers.register({ id: 'unavailable-globals', source: `
        function verify() {
            return { passed: [typeof process, typeof require, typeof fetch, typeof Buffer]
                .every(t => t === 'undefined') };
        }
    ` });
    assert.equal((await verifiers.execute({ id: 'unavailable-globals', payload: '{}' })).status, 'passed');
    verifiers.register({ id: 'oversized-output', source: `
        function verify() { return { passed: true, publicFailures: ['x'.repeat(17000)] }; }
    ` });
    assert.equal((await verifiers.execute({ id: 'oversized-output', payload: '{}' })).status, 'error');
    for (const payload of ['{"amount":"120"}','{"amount":null}']) {
        assert.equal((await verifiers.execute({ id: 'schema-fields', payload, requiredFields: ['amount'] })).status, 'failed');
    }
});

test('cold stores serialize quota reservations across instances, pin archived refs and reject corrupt indexes', async t => {
    let time = 10000;
    const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-artifact-queue-')));
    t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
    const open = () => createArtifactStore({ dataDir, maxProjectBytes: 10, maxGlobalBytes: 10,
        maxArtifactBytes: 10, now: () => time, orphanRetentionMs: 100 });
    const scope = { projectId: 'p', rootTaskId: 'r', planId: 'pl', nodeId: 'n' };
    const put = content => open().put({ ...scope, attemptId: content, content });
    const writes = await Promise.allSettled(['111111','222222'].map(put));
    assert.deepEqual(writes.map(r => r.status), ['fulfilled','rejected']);
    const { artifactRef } = writes[0].value;
    assert.equal((await put('111111')).artifactRef, artifactRef);
    assert.equal((await open().stats('p')).globalUsed, 6);
    for (const key of ['projectId','rootTaskId','planId','nodeId','attemptId']) {
        await assert.rejects(open().get(artifactRef, { ...scope, attemptId: '111111', [key]: 'wrong' }), /越权/);
    }
    await assert.rejects(open().put({ ...scope, attemptId: '111111', content: 'new' }), /不可更改/);
    await open().archiveRefs('p', [artifactRef]);
    await open().releaseProject('p');
    time += 101;
    assert.deepEqual((await open().sweep()).removed, []);
    assert.equal((await open().get(artifactRef, scope)).content, '111111');
    const index = path.join(dataDir, 'artifacts', 'index.json');
    await writeFile(index, '{"version":1,"blobs":[],"refs":{},"reservations":{}}');
    await assert.rejects(put('333'), /索引/);
    assert.deepEqual(JSON.parse(await readFile(index, 'utf8')).blobs, []);
});

test('a complete snapshot cleans up abandoned writes only after retention and preserves active attempts', async t => {
    const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-orphans-')));
    t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
    let time = 1000;
    const open = () => createArtifactStore({ dataDir, now: () => time, orphanRetentionMs: 100 });
    const row = { projectId: 'p', rootTaskId: 'r', planId: 'plan', nodeId: 'n', attemptId: 'a', content: 'work' };
    const ref = await open().put(row);
    await open().sweep({ refs: [], attempts: ['a'] });
    assert.equal((await open().get(ref.artifactRef, row)).content, row.content);
    await assert.rejects(open().sweep({ refs: ['invalid'], attempts: [] }), /不完整/);
    assert.equal((await open().stats('p')).projectUsed, 4);
    await open().sweep({ refs: [], attempts: [] });
    assert.equal((await open().stats('p')).globalUsed, 4);
    time += 99;
    assert.deepEqual((await open().sweep()).removed, []);
    time++;
    assert.deepEqual((await open().sweep()).removed, [ref.hash]);
});

test('changed acceptance, topology and ambiguous splits cannot inherit node identities or independent proofs', () => {
    const rows = [{ id: 'D1', memberId: 'm', goal: '输入', acceptance: 'a', after: [] },
        { id: 'D2', memberId: 'm', goal: '输出', acceptance: 'b', after: ['D1'] }];
    const prior = assignNodeIds(rows);
    const next = assignNodeIds([{ ...rows[0], acceptance: 'new' }, rows[1]], prior);
    assert.ok(next.every((s,i) => s.nodeId !== prior[i].nodeId));
    assert.notEqual(assignNodeIds([rows[0], { ...rows[1], after: [] }], prior)[1].nodeId, prior[1].nodeId);
    assert.notEqual(assignNodeIds([rows[0], { ...rows[0], id: 'D2' }], prior)[0].nodeId, prior[0].nodeId);
    const accepted = prior.map(s => ({ ...s, status: 'succeeded', verification: { status: 'passed' }, result: 'ok' }));
    const scope = priorSteps => computeReworkScope({ steps: accepted, priorSteps, targetIds: ['D2'] });
    for (const change of [{ verification: undefined }, { model: 'new' }, { configDigest: 'new' }]) {
        assert.deepEqual(scope([{ ...accepted[0], ...change }, accepted[1]]).rerunIds, ['D1','D2']);
    }
});
