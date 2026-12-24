import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { prepareExercise } from '../../hub/demo-progress.mjs'
import { launch, root } from './launch.mjs'

const { version } = JSON.parse(await readFile(path.join(root, 'package.json')))
const out = path.resolve(root, '../../build/desktop')
const setup = path.join(out, 'Mariana-Setup-' + version + '-x64.exe')
const legacyVersion = ['0.1.2', '0.1.1', '0.1.0'].find(candidate => candidate !== version &&
    existsSync(path.join(out, 'Mariana-Setup-' + candidate + '-x64.exe'))) ?? version
const previous = path.join(out, 'Mariana-Setup-' + legacyVersion + '-x64.exe')

test('private installation, busy guard, upgrade, downgrade guard, persisted work and retryable uninstall', { timeout: 300000 }, async t => {
    const folder = await mkdtemp(path.join(out, '安装验证 '))
    const marker = path.join(folder, 'mariana-install.ini')
    const program = path.join(folder, 'app/Mariana.exe')
    const personal = path.join(folder, '我的导出.md')
    t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }))
    function install(code = 0, installer = setup) {
        // NSIS requires the absolute /D argument last and unquoted, even for spaces.
        const result = spawnSync(installer, ['/S', '/D=' + folder], { windowsHide: true,
            windowsVerbatimArguments: true, timeout: 90000 })
        assert.ifError(result.error)
        assert.equal(result.status, code)
    }
    const markVersion = value => writeFile(marker, '[Mariana]\r\nVersion=' + value + '\r\n')
    const legacy = existsSync(previous) && previous !== setup
    t.diagnostic('Installing ' + (legacy ? legacyVersion : version) + ' then upgrading to ' + version)
    install(0, legacy ? previous : setup)
    const assets = path.join(folder, 'app/resources/app/apps/hub/workbench/dist/assets')
    const oldFiles = await readdir(assets)
    assert.ok(existsSync(program))
    await writeFile(personal, '我的文件')
    const uninstaller = path.join(folder,'Uninstall.exe')
    for (const filepath of [marker, uninstaller]) {
        const before = await readFile(filepath)
        await chmod(filepath,0o444)
        try { install(14) } finally { await chmod(filepath,0o666) }
        assert.deepEqual(await readFile(filepath),before)
    }
    const { app, page, open, home } = await launch(t, {}, program)
    assert.equal(await app.evaluate(({app}) => app.isPackaged), true)
    assert.equal(await page.evaluate(async () => (await window.marianaDesktop.state()).version), legacy ? legacyVersion : version)
    await prepareExercise({url: new URL(page.url()).origin})
    await page.getByRole('button', { name: '打开待办' }).filter({hasText: '1'}).waitFor()
    install(10)
    await app.close()
    await markVersion('99.0.0')
    install(11)
    await markVersion(legacy ? legacyVersion : version)
    await writeFile(path.join(assets, '用户文件.txt'), '我自己的文件')
    install()
    const currentFiles = await readdir(assets)
    const obsolete = oldFiles.filter(name => !currentFiles.includes(name))
    if (legacy) assert.ok(obsolete.length > 0)
    const tree = await readdir(folder,{recursive:true})
    assert.ok(!tree.some(name => name.endsWith('.tmp') || obsolete.includes(path.basename(name))))
    assert.equal(await readFile(path.join(folder, tree.find(name => name.endsWith('用户文件.txt'))),'utf8'), '我自己的文件')
    assert.ok((await readFile(marker, 'utf8')).includes('Version=' + version))
    const second = await open()
    assert.equal(await second.page.evaluate(async () => (await window.marianaDesktop.state()).version),version)
    await second.page.getByRole('tab', { name: 'Agent 协作' }).click()
    await second.page.locator('.hive-queue > button').getByText('产品发布 · 实时演练').waitFor()
    await second.app.close()
    const node = path.join(folder,'app/resources/bin/node.exe')
    const hold = spawn(node,['-e',"console.log('ready'); setTimeout(()=>{},45000)"],{windowsHide:true,stdio:['ignore','pipe','pipe']})
    try {
        await once(hold.stdout,'data')
        const busy = spawnSync(uninstaller,['/S'],{windowsHide:true,timeout:15000})
        assert.ifError(busy.error)
        // The self-copying NSIS parent may return before its worker finishes.
        await wait(1600)
        assert.equal(hold.exitCode,null)
        for (const file of [uninstaller, marker, node, program]) assert.ok(existsSync(file), file)
    } finally {
        if (hold.exitCode === null) {
            const done = once(hold,'exit')
            hold.kill()
            await done
        }
    }
    const result = spawnSync(uninstaller, ['/S'], { windowsHide: true, timeout: 30000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0)
    for (let i=0; i<100 && existsSync(uninstaller); i++) await wait(150)
    assert.ok(!existsSync(marker) && !existsSync(program) && !existsSync(uninstaller) && !existsSync(node))
    assert.equal(await readFile(path.join(folder, tree.find(name => name.endsWith('用户文件.txt'))),'utf8'), '我自己的文件')
    assert.ok(existsSync(path.join(home, 'hub')))
    assert.equal(await readFile(personal, 'utf8'), '我的文件')
})
