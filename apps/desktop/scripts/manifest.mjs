import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

// Only inventories from the build repository become deletion instructions.
// Do not trust a list of paths in the writable installation directory.
export async function inventory(source) {
    const entries = await readdir(source, { recursive:true, withFileTypes:true })
    return entries.filter(e => e.isFile()).map(e =>
        path.relative(source, path.join(e.parentPath, e.name)).split(path.sep).join('/')
    ).sort()
}
export async function archiveInventory(directory, version, files) {
    await mkdir(directory, {recursive:true})
    await writeFile(path.join(directory, version + '.txt'), files.join('\n') + '\n')
}

function emit(files) {
    const folders = new Set()
    const lines = []
    for (const relative of files) {
        const parts = relative.split('/')
        if (!parts.every(p => /^[\w.-]+$/.test(p) && !p.endsWith('.'))) throw new Error('Unsupported release filename ' + relative)
        lines.push('!insertmacro ${action}File "' + parts.join('\\') + '"')
        while (parts.length > 1) {
            parts.pop()
            folders.add(parts.join('\\'))
        }
    }
    for (const folder of [...folders].sort((a,b) => b.length - a.length)) {
        lines.push('!insertmacro ${action}Folder "' + folder + '"')
    }
    return lines
}

export async function manifest(source, file, directory, version) {
    const current = await inventory(source)
    const lines = ['!macro CurrentFiles action', ...emit(current), '!macroend', '!macro PreviousFiles action']
    const catalogs = await readdir(directory).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
    })
    let versions = 0
    for (const name of catalogs.sort()) {
        if (!/^\d+\.\d+\.\d+\.txt$/.test(name) || name === version + '.txt') continue
        const previous = (await readFile(path.join(directory,name),'utf8')).trim().split(/\r?\n/)
        lines.push((versions++ ? '${ElseIf}' : '${If}') + ' $R2 == "' + name.slice(0,-4) + '"', ...emit(previous))
    }
    if (versions) lines.push('${Else}')
    lines.push('!insertmacro CurrentFiles ${action}')
    if (versions) lines.push('${EndIf}')
    lines.push('!macroend')
    await writeFile(file, '\ufeff' + lines.join('\r\n') + '\r\n')
    return current
}
