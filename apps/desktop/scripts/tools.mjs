import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import seven from '7zip-bin'

export const root = path.resolve(import.meta.dirname, '../../..')
const cache = path.join(root, 'build', 'desktop-tools')
async function download(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) })
    if (!res.ok) throw new Error(url + ' HTTP ' + res.status)
    return Buffer.from(await res.arrayBuffer())
}

export async function compiler() {
    // Same SHA-512 pin as app-builder-lib 26.0.12, targets/nsis/nsisUtil.js.
    const sha = 'VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q=='
    const name = 'nsis-3.0.4.1'
    const target = path.join(cache, name)
    const file = target + '.7z'
    await mkdir(cache, { recursive: true })
    const archive = await readFile(file).catch(() =>
        download('https://github.com/electron-userland/electron-builder-binaries/releases/download/' + name + '/' + name + '.7z'))
    if (createHash('sha512').update(archive).digest('base64') !== sha) throw new Error('Invalid NSIS archive')
    await writeFile(file, archive)
    execFileSync(seven.path7za, ['x', '-y', '-o' + target, file], { windowsHide: true })
    return path.join(target, 'Bin', 'makensis.exe')
}

export async function nodeLicense() {
    const file = path.join(cache, 'node-' + process.version + '-LICENSE')
    const installed = path.join(path.dirname(process.execPath), 'LICENSE')
    await mkdir(cache, { recursive: true })
    const data = await readFile(installed).catch(() => readFile(file)).catch(() =>
        download('https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE'))
    if (!data.toString().includes('Node.js')) throw new Error('Missing Node.js license')
    await writeFile(file, data)
    return file
}
