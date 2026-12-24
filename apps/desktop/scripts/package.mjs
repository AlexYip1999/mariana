import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import path from 'node:path'
import { NtExecutable, NtExecutableResource, Data, Resource } from 'resedit'
import { manifest, archiveInventory } from './manifest.mjs'
import { compiler, nodeLicense, root } from './tools.mjs'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build on Windows x64 with x64 Node.js.')
const desktop = path.join(root, 'apps/desktop')
const electron = path.join(desktop, 'node_modules/electron/dist')
const release = path.join(root, 'build/vs2022/bin/Release')
const { name, productName, version } = JSON.parse(await readFile(path.join(desktop, 'package.json')))
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Use a three-part release version')
const output = path.join(root, 'build/desktop')
const portable = path.join(output, 'win-x64')
const setup = path.join(output, 'Mariana-Setup-' + version + '-x64.exe')
await access(path.join(release, 'agent-hub-host.exe'))
await access(path.join(root, 'apps/hub/workbench/dist/index.html'))
await mkdir(output, { recursive: true })

async function runtime() {
    if (process.env.MARIANA_VC_REDIST) return process.env.MARIANA_VC_REDIST
    const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
    const installations = JSON.parse(execFileSync(vswhere, ['-products', '*', '-format', 'json', '-utf8'], { windowsHide: true }))
    for (const { installationPath } of installations) {
        const base = path.join(installationPath, 'VC/Redist/MSVC')
        const versions = await readdir(base).catch(() => [])
        for (const v of versions.sort((a,b) => b.localeCompare(a, 'en', { numeric: true }))) {
            const folder = path.join(base, v, 'x64/Microsoft.VC143.CRT')
            if (existsSync(path.join(folder, 'msvcp140.dll'))) return folder
        }
    }
    throw new Error('Set MARIANA_VC_REDIST to the x64 Microsoft.VC143.CRT directory.')
}

async function executable(dest) {
    const pe = NtExecutable.from(await readFile(path.join(electron, 'electron.exe')), { ignoreCert: true })
    const res = NtExecutableResource.from(pe)
    const icon = Data.IconFile.from(await readFile(path.join(desktop, 'assets/mariana.ico')))
    const [group] = Resource.IconGroupEntry.fromEntries(res.entries)
    Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icon.icons.map(i => i.data))
    const [info] = Resource.VersionInfo.fromEntries(res.entries)
    info.setFileVersion(version)
    info.setProductVersion(version)
    for (const lang of info.getAllLanguagesForStringValues()) {
        info.setStringValues(lang, { ProductName: productName, FileDescription: productName, CompanyName: 'Mariana',
            OriginalFilename: 'Mariana.exe', InternalName: name })
    }
    info.outputToResourceEntries(res.entries)
    res.outputResource(pe)
    await writeFile(path.join(dest, 'Mariana.exe'), new Uint8Array(pe.generate()))
}

async function assemble(dest) {
    const copy = (source, rel) => cp(source, path.join(dest, rel), { recursive: true })
    await cp(electron, dest, { recursive: true,
        filter: src => !['electron.exe','default_app.asar'].includes(path.basename(src)) })
    await executable(dest)
    const app = 'resources/app/'
    await mkdir(path.join(dest, app), { recursive: true })
    await writeFile(path.join(dest, app, 'package.json'), JSON.stringify({
        name, productName, version, type: 'module', main: 'apps/desktop/main.mjs',
    }))
    const hub = (await readdir(path.join(root, 'apps/hub')))
        .filter(f => f.endsWith('.mjs') && !['check-live.mjs', 'demo-progress.mjs'].includes(f))
    for (const file of [
        'LICENSE', 'NOTICE', 'resources/studio-org.json', 'resources/review-org.json',
        ...['main.mjs','state.mjs','preload.cjs','assets/mariana.ico','assets/tray.png'].map(f => 'apps/desktop/' + f),
        ...[...hub,'public','workbench/dist','workbench/ROWBOAT-LICENSE'].map(f => 'apps/hub/' + f),
    ]) await copy(path.join(root, file), app + file)
    for (const pkg of ['react','react-dom','scheduler','lucide-react']) {
        await copy(path.join(root, 'apps/hub/workbench/node_modules', pkg, 'LICENSE'), 'licenses/' + pkg + '.txt')
    }
    for (const f of ['agent-hub-host.exe','acp']) await copy(path.join(release, f), 'resources/bin/' + f)
    const crt = await runtime()
    for (const file of (await readdir(crt)).filter(f => f.endsWith('.dll'))) await copy(path.join(crt,file), 'resources/bin/' + file)
    await copy(process.execPath, 'resources/bin/node.exe')
    await copy(await nodeLicense(), 'licenses/node.txt')
}

const catalogs = path.join(desktop, 'releases')
const work = await mkdtemp(path.join(output, '.stage-'))
try {
    const source = path.join(work, 'win-x64')
    const installer = path.join(work, path.basename(setup))
    const list = path.join(work, 'uninstall.nsh')
    await assemble(source)
    const contents = await manifest(source, list, catalogs, version)
    const nsis = await compiler()
    execFileSync(nsis, ['/V2', '/INPUTCHARSET', 'UTF8', '/DVERSION=' + version, '/DSOURCE=' + source,
        '/DOUTPUT=' + installer, '/DFILES=' + list, path.join(desktop,'installer.nsi')], { cwd: desktop,
        env: { ...process.env, NSISDIR: path.dirname(path.dirname(nsis)) }, windowsHide:true, stdio:'inherit' })
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(installer)) digest.update(chunk)
    // Replace only a previous generated portable bundle.
    const old = path.join(work, 'old')
    if (existsSync(portable)) {
        const meta = JSON.parse(await readFile(path.join(portable,'resources/app/package.json')))
        if (meta.name !== name) throw new Error('Unexpected output directory ' + portable)
        await rename(portable, old)
    }
    try { await rename(source, portable) }
    catch (error) {
        if (existsSync(old)) await rename(old, portable)
        throw error
    }
    await rename(installer, setup)
    await writeFile(setup + '.sha256', digest.digest('hex') + '  ' + path.basename(setup) + '\n')
    await archiveInventory(catalogs, version, contents)
    console.log(portable, setup)
} finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 })
}
