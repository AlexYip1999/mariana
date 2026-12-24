import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { compiler } from '../scripts/tools.mjs'
import { manifest, archiveInventory } from '../scripts/manifest.mjs'
import { root } from './launch.mjs'

test('upgrade keeps old executable, version, shortcuts and uninstall entry through metadata and registration failures', async t => {
    const work = await mkdtemp(path.resolve(root, '../../build/desktop-transaction-'))
    const folder = path.join(work, '安装目录')
    const marker = path.join(folder,'mariana-install.ini')
    const uninstall = path.join(folder,'Uninstall.exe')
    const program = path.join(folder,'app/Mariana.exe')
    const source = path.join(work,'payload')
    const files = path.join(work,'files.nsh')
    const script = path.join(work,'upgrade.nsi')
    const nsis = await compiler()
    t.after(() => rm(work, {recursive:true, force:true, maxRetries:5}))
    await mkdir(source)
    await mkdir(folder)
    for (const sub of ['start','desktop']) await mkdir(path.join(folder,sub))
    const setup = path.join(work,'setup.exe')
    // Redirect the two shared shortcut locations and registry writes to this fixture.
    const template = (await readFile(path.join(root,'installer.nsi'),'utf8'))
        .replaceAll('$LOCALAPPDATA\\Programs\\Mariana Desktop', '$INSTDIR')
        .replaceAll('$SMPROGRAMS', '$INSTDIR\\start').replaceAll('$DESKTOP', '$INSTDIR\\desktop')
        .replaceAll('assets\\mariana.ico', path.join(root,'assets/mariana.ico'))
        .replace(/WriteReg(?:Str|DWORD) HKCU "\$\{REG\}" /g, 'WriteINIStr "$INSTDIR\\registration.ini" "Mariana" ')
        .replaceAll('DeleteRegKey HKCU "${REG}"','Delete "$INSTDIR\\registration.ini"')
    async function build(version, fail = false) {
        await writeFile(path.join(source,'Mariana.exe'), version)
        const catalog = path.join(work,'catalog')
        await writeFile(path.join(source,'index-' + version + '.js'), version)
        const current = await manifest(source, files, catalog, version)
        await archiveInventory(catalog, version, current)
        await writeFile(script, fail ? template.replace('IfErrors ${failure}',
            'StrCmp "${version}" "${VERSION}" 0 +2\n    SetErrors\n    IfErrors ${failure}') : template)
        execFileSync(nsis, ['/V2','/INPUTCHARSET','UTF8','/DVERSION=' + version,'/DSOURCE=' + source,
            '/DOUTPUT=' + setup, '/DFILES=' + files, script],
            {cwd:root, windowsHide:true, env:{...process.env, NSISDIR:path.dirname(path.dirname(nsis))}})
        await rm(path.join(source,'index-' + version + '.js'))
    }
    function install(status) {
        const result = spawnSync(setup, ['/S', '/D=' + folder],
            {windowsHide:true, windowsVerbatimArguments:true, timeout:15000})
        assert.ifError(result.error)
        assert.equal(result.status,status)
    }
    await build('0.0.9')
    install(0)
    const tracked = [marker, uninstall, program, ...['start','desktop'].map(d => path.join(folder,d,'Mariana Desktop.lnk'))]
    const snapshot = () => Promise.all(tracked.map(f => readFile(f)))
    const before = await snapshot()
    await build('0.1.0', true)
    for (const file of [marker, uninstall]) {
        await chmod(file,0o444)
        try { install(14) } finally { await chmod(file,0o666) }
        assert.deepEqual(await snapshot(), before)
    }
    install(13)
    assert.deepEqual(await snapshot(), before)
    assert.match(await readFile(path.join(folder,'registration.ini'),'utf8'), /DisplayVersion=0.0.9/)
    assert.ok(!(await readdir(folder)).some(name => name.endsWith('.tmp')))
    await build('0.1.0')
    install(0)
    assert.equal(await readFile(program,'utf8'),'0.1.0')
    assert.match(await readFile(marker,'utf8'), /Version=0.1.0/)
    assert.deepEqual((await readdir(path.join(folder,'app'))).sort(), ['Mariana.exe','index-0.1.0.js'])
    assert.ok(!(await readdir(folder)).some(name => name.endsWith('.tmp') || name.startsWith('升级保留文件')))
})
