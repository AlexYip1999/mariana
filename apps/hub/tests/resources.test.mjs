import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createResources } from '../resources.mjs';
import { jsonFile } from '../storage.mjs';

async function fixture(t) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'Mariana Hub 资源 ')));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'hub', 'data');
    await mkdir(home);
    async function write(relative, text) {
        const file = path.join(home, relative);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text);
        return file;
    }
    return { root, home, dataDir, write, service: createResources({ home, dataDir }) };
}

test('inventory groups matching skill directories, detects divergent copies and exposes metadata only', async t => {
    const { home, dataDir, write, service } = await fixture(t);
    const body = 'Private instructions, do not expose in inventory';
    await write('.codex/skills/Writer/SKILL.md', body);
    await write('.codex/skills/.system/helper/SKILL.md', 'helper instructions');
    await write('.agents/skills/writer/SKILL.md', body);
    await write('.dsh/skills/writer/SKILL.md', body);
    await write('.claude/skills/check/SKILL.md', 'first version');
    await write('.codemaker/skills/check/SKILL.md', 'different version');
    await write('.dsh/memories/secret.md', 'private third party memory');
    await write('.codex/sessions/other/SKILL.md', 'private third party session');
    await write('.claude/skills/bad name/SKILL.md', 'invalid folder');
    await write('.claude/skills/missing/README.md', 'no skill');

    const inventory = await service.inventory();
    assert.deepEqual(inventory.skills, [
        { id: 'check', name: 'check', terminals: ['claude-code', 'codemaker'], different: true },
        { id: 'helper', name: 'helper', terminals: ['codex'], different: false },
        { id: 'writer', name: 'Writer', terminals: ['codex', 'dsh', 'shared'], different: false },
    ]);
    assert.deepEqual(Object.fromEntries(inventory.terminals.map(item => [item.id, item.skillCount])),
        { offline: 0, codex: 2, 'claude-code': 1, dsh: 1, codemaker: 1 });
    assert.ok(inventory.terminals.every(item => item.installed));
    assert.deepEqual(inventory.memories, []);
    assert.deepEqual(inventory.bindings, {});
    assert.ok(!JSON.stringify(inventory).includes(JSON.stringify(home).slice(1, -1)));
    assert.doesNotMatch(JSON.stringify(inventory), /Private|private|version|instructions|[0-9a-f]{64}/);
    await assert.rejects(stat(dataDir), { code: 'ENOENT' });
});

test('only explicit, unambiguous and still-pinned skill copies enter a role context', async t => {
    const { service, write, home, dataDir } = await fixture(t);
    const role = 'studio/tech-lead';
    await write('.codex/skills/translate/SKILL.md', 'translate this');
    await write('.agents/skills/team/SKILL.md', 'collaborate');
    await write('.codex/skills/unused/SKILL.md', 'unused');
    assert.deepEqual(await service.context({ role }), { skills: [], memories: [] });
    await service.setBindings({ role, skills: ['team', 'translate'] });
    const reopened = createResources({ home, dataDir });
    assert.deepEqual((await reopened.context({ role })).skills, [
        { id: 'team', text: 'collaborate' }, { id: 'translate', text: 'translate this' },
    ]);
    assert.deepEqual((await reopened.context({ role: 'other/tech-lead' })).skills, []);
    assert.doesNotMatch(await readFile(path.join(dataDir, 'resources.json'), 'utf8'), /collaborate|translate this/);
    await write('.dsh/skills/team/SKILL.md', 'different');
    await write('.codex/skills/translate/SKILL.md', 'changed');
    assert.deepEqual((await reopened.context({ role })).skills, []);
    await assert.rejects(reopened.setBindings({ role, skills: ['team'] }));
    assert.deepEqual((await reopened.inventory()).bindings[role], ['team', 'translate']);
    await reopened.setBindings({ role, skills: ['translate'] });
    assert.deepEqual((await reopened.context({ role })).skills, [{ id: 'translate', text: 'changed' }]);
    await reopened.setBindings({ role, skills: [] });
    assert.deepEqual((await reopened.inventory()).bindings, {});
});

test('Hub memories persist, stay scoped and survive concurrent writes and deletion', async t => {
    const { home, dataDir, service } = await fixture(t);
    const scope = 'review/qa';
    const original = await service.inventory();
    assert.deepEqual(original.terminals.filter(t => t.installed).map(t => t.id), ['offline']);
    await Promise.all([
        service.saveMemory({ scope, text: ' A ' }),
        service.saveMemory({ scope: 'studio/qa', text: 'B' }),
        service.saveMemory({ scope, text: 'C' }),
    ]);
    const reopened = createResources({ home, dataDir });
    assert.deepEqual((await reopened.context({ role: scope })).memories, ['A', 'C']);
    const { memories } = await reopened.inventory();
    assert.equal(memories.length, 3);
    assert.equal(new Set(memories.map(item => item.id)).size, 3);
    assert.ok(memories.every(item => Number.isFinite(Date.parse(item.createdAt))));
    const id = memories.find(item => item.text === 'A').id;
    await reopened.deleteMemory({ id });
    await assert.rejects(reopened.deleteMemory({ id }));
    assert.deepEqual((await service.context({ role: scope })).memories, ['C']);
    assert.deepEqual((await service.context({ role: 'studio/qa' })).memories, ['B']);
});

test('rejects path injection, linked directories and hard-linked files including redirected Hub data', async t => {
    const { root, home, dataDir, service, write } = await fixture(t);
    const role = 'review/qa';
    const outside = await write('outside/skills/leak/SKILL.md', 'private');
    await mkdir(path.join(home, '.codex/skills/linked'), { recursive: true });
    await link(outside, path.join(home, '.codex/skills/linked/SKILL.md'));
    await symlink(path.join(home, 'outside'), path.join(home, '.dsh'), 'junction');
    await symlink(path.dirname(outside), path.join(home, '.codex/skills/alias'), 'junction');
    assert.deepEqual((await service.inventory()).skills, []);
    for (const id of ['../leak', '..\\leak', 'leak', 'linked', 'alias', 'to/other', '__proto__']) {
        await assert.rejects(service.setBindings({ role, skills: [id] }));
    }
    for (const scope of ['../x', 'a/../b', '/a', '', 'bad\\name', '__proto__']) {
        await assert.rejects(service.saveMemory({ scope, text: 'test' }));
    }
    assert.throws(() => createResources({ home, dataDir: path.join(home, '.claude/skills') }));
    await symlink(path.join(home, 'outside'), path.join(root, 'hub'), 'junction');
    await assert.rejects(service.saveMemory({ scope: role, text: 'test' }), /Unsafe/);
    await assert.rejects(stat(dataDir), { code: 'ENOENT' });
    assert.equal(await readFile(outside, 'utf8'), 'private');
});

test('limits bytes, unique bindings and aggregate context without partially changing state', async t => {
    const { write, service } = await fixture(t);
    const role = 'review/qa';
    await write('.codex/skills/huge/SKILL.md', 'x'.repeat(32769));
    await write('.codex/skills/full/SKILL.md', 'x'.repeat(32768));
    await write('.codex/skills/more/SKILL.md', 'another');
    for (const skills of [['huge'], ['full', 'more'], ['more', 'more'], Array.from({ length: 9 }, (_, i) => 's' + i)]) {
        await assert.rejects(service.setBindings({ role, skills }));
    }
    await assert.rejects(service.saveMemory({ scope: role, text: ' ' }));
    await assert.rejects(service.saveMemory({ scope: role, text: '字'.repeat(683) }));
    await assert.rejects(service.setBindings({ role, skills: ['full'] }));
    await write('.codex/skills/full/SKILL.md', 'x'.repeat(32768 - Buffer.byteLength('Skill full\n')));
    await service.setBindings({ role, skills: ['full'] });
    await assert.rejects(service.saveMemory({ scope: role, text: 'x' }));
    assert.deepEqual((await service.context({ role })).memories, []);
    await service.setBindings({ role, skills: ['more'] });
    await service.saveMemory({ scope: role, text: 'x' });
    await assert.rejects(service.setBindings({ role, skills: ['full'] }));
    assert.deepEqual((await service.inventory()).bindings[role], ['more']);
});

test('a corrupt Hub state is neither returned as context nor overwritten on retry', async t => {
    const { service, dataDir } = await fixture(t);
    await mkdir(dataDir, { recursive: true });
    const target = path.join(dataDir, 'resources.json');
    await writeFile(target, 'private-invalid-json');
    await assert.rejects(service.inventory(), /Unable to access Hub resources/);
    await assert.rejects(service.saveMemory({ scope: 'studio/qa', text: 'B' }));
    assert.equal(await readFile(target, 'utf8'), 'private-invalid-json');
});

test('both Hub stores refuse redirected, linked and oversized targets even after startup', async t => {
    const { root, home, dataDir, write } = await fixture(t);
    const external = await write('outside.json', '[]');
    assert.throws(() => jsonFile(dataDir, '../teams.json'));
    for (const [name, limit] of [['teams.json', 16 * 1024 * 1024], ['resources.json', 1024 * 1024]]) {
        const target = path.join(dataDir, name);
        const store = jsonFile(dataDir, name);
        assert.deepEqual(await store.read([]), []);
        await store.write(['first']);
        await store.write(['second']);
        assert.deepEqual(await store.read(), ['second']);
        await unlink(target);
        await link(external, target);
        await assert.rejects(store.read(), /Unsafe/);
        await assert.rejects(store.write([]), /Unsafe/);
        await unlink(target);
        await store.write([]);
        await truncate(target, limit + 1);
        await assert.rejects(store.read(), /oversized/);
        await assert.rejects(store.write([]), /oversized/);
        assert.equal((await stat(target)).size, limit + 1);
    }
    const redirected = path.join(root, 'redirected');
    await symlink(home, redirected, 'junction');
    const store = jsonFile(redirected, 'teams.json');
    await assert.rejects(store.read(), /Unsafe/);
    await assert.rejects(store.write([]), /Unsafe/);
    await assert.rejects(stat(path.join(home, 'teams.json')), { code: 'ENOENT' });
    assert.equal(await readFile(external, 'utf8'), '[]');
});
