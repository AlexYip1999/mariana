import { _electron as electron } from 'playwright-core'
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
export const exe = process.env.MARIANA_TEST_EXE || path.join(root, 'node_modules/electron/dist/electron.exe')
export async function launch(t, opts = {}, installed = process.env.MARIANA_TEST_EXE) {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mariana-client-')))
    const env = { ...process.env, MARIANA_DESKTOP_PROFILE: path.join(home, 'profile'), MARIANA_HUB_PORT: '0',
        MARIANA_HUB_DATA: path.join(home,'hub'), MARIANA_OFFLINE_WORK_MS: '400', USERPROFILE: home,
        npm_node_execpath: process.execPath, ...opts }
    for (const key of ['MARIANA_HUB_HOST', 'MARIANA_NODE', 'ELECTRON_RUN_AS_NODE']) delete env[key]
    let app, child
    async function open() {
        app = await electron.launch({ executablePath: installed || exe, args: installed ? [] : [root],
            env, timeout: 22000 })
        child = app.process()
        const page = await app.firstWindow({ timeout: 15000 })
        page.setDefaultTimeout(8000)
        await page.locator('#tab-chat').waitFor()
        await page.waitForLoadState('load')
        await page.waitForFunction(() => !!window.marianaDesktop && !!document.querySelector('.desktop-live'))
        return { app, page }
    }
    t.after(async () => {
        if (child && child.exitCode === null && child.signalCode === null) {
            await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }) }).catch(() => {})
            await app.close()
        }
        await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
    })
    const capture = async (page, name) => {
        const dir = process.env.DESKTOP_SCREENSHOTS
        if (dir) {
            await mkdir(dir, { recursive: true })
            await page.screenshot({path: path.join(dir,name + '.png')})
        }
    }
    return { ...await open(), env, home, capture, open }
}
