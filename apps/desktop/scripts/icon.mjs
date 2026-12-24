import { Resvg } from '@resvg/resvg-js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
const folder = new URL('../assets/', import.meta.url)
await mkdir(folder, { recursive: true })
const svg = await readFile(new URL('../../hub/public/mark.svg', import.meta.url))
const sizes = [16, 24, 32, 48, 64, 128, 256]
const head = Buffer.alloc(6 + 16 * sizes.length)
head.writeUInt16LE(1, 2)
head.writeUInt16LE(sizes.length, 4)
let offset = head.length
const tiles = sizes.map((size, i) => {
    const data = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng()
    const at = 6 + i * 16
    head[at] = head[at + 1] = size % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(data.length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += data.length
    return data
})
await writeFile(new URL('mariana.ico', folder), Buffer.concat([head, ...tiles]))
await writeFile(new URL('tray.png', folder), tiles[2])
