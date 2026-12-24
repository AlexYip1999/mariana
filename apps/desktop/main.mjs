import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, Notification, screen, session, shell, Tray } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHub } from '../hub/server.mjs'
import { restoreBounds, settings, summarize, trustedPage } from './state.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const profilePath = process.env.MARIANA_DESKTOP_PROFILE
if (profilePath && path.isAbsolute(profilePath)) {
    mkdirSync(profilePath, { recursive: true })
    app.setPath('userData', profilePath)
}
app.setName('Mariana Desktop')
const appId = 'Mariana.Desktop'
app.setAppUserModelId(appId)
const icon = path.join(here, 'assets', 'mariana.ico')
const windows = () => BrowserWindow.getAllWindows()
let main, tray, hub, config, quitInProgress = false
let status = { active: 0, waiting: 0, online: false, projects: 0, sequential: 0, chats: [] }, timer, poll, detach
const completed = new Map()
const unsaved = new Set()
const activityLabel = () => {
    const blocked = status.orders?.filter(o => o.stage === 'waiting').length ?? 0
    return [status.active > blocked && (status.active - blocked) + ' 项执行中',
        blocked && blocked + ' 项等待条件'].filter(Boolean).join(' · ') || '本机在线'
}
let missingChat = false, lastChat
const state = () => ({ ...status, resume: config.data.resume !== false, version: app.getVersion(), notifications: config.data.notifications !== false })
function broadcast() {
    for (const win of windows()) {
        if (!win.webContents.isDestroyed() && trustedPage(win.webContents.getURL(), hub.url))
            win.webContents.send('mariana:state', state())
    }
    tray?.setToolTip('Mariana Desktop · ' + (!status.online ? '执行宿主已断开，请重启客户端' :
        (status.incomplete ? '部分记录不可用 · ' : '') + activityLabel() + ' · ' + status.waiting + ' 项待处理'))
}
function front(win = main) {
    if (!win || win.isDestroyed()) return
    const wc = win.webContents
    if (wc.isCrashed()) {
        const url = wc.getURL()
        void win.loadURL(trustedPage(url, hub.url) ? url : hub.url + '/').catch(error => {
            if (!quitInProgress && !win.isDestroyed() && error.code !== 'ERR_ABORTED')
                dialog.showErrorBox('工作台恢复失败', '请重新启动 Mariana Desktop。')
        })
    }
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
}
function showResult(result) {
    front()
    const id = result.chatId || result.id
    if (/^[a-f0-9-]{36}$/i.test(id) && !main.isDestroyed()) {
        const wc = main.webContents
        const navigate = () => {
            if (!wc.isDestroyed() && trustedPage(wc.getURL(), hub.url))
                wc.send('mariana:route', (result.chatId ? 'chat/' : 'hive/') + id)
        }
        if (wc.isLoadingMainFrame()) wc.once('did-finish-load', navigate)
        else navigate()
    }
}
async function refresh() {
    if (!hub || quitInProgress) return
    try {
        const snapshot = await hub.activity()
        if (quitInProgress) return
        status = summarize(snapshot)
        const { waiting } = status
        const changed = [...completed.values()]
        completed.clear()
        if (changed.length && state().notifications && !BrowserWindow.getFocusedWindow() && Notification.isSupported()) {
            const task = changed.find(r => !r.chatId)
            const notification = new Notification({ title: 'Mariana Desktop', icon, silent: true,
                body: changed.length + ' 项工作有新结果' + (waiting ? '，' + waiting + ' 项待你处理' : '，点击查看') })
            notification.on('click', () => showResult(task ?? changed[0]))
            notification.show()
        }
    } catch { status = { ...status, incomplete: true } }
    if (!quitInProgress) broadcast()
}
function invalidate() {
    timer ??= setTimeout(() => { timer = undefined; void refresh() }, 80)
}
function commands(win) {
    return Menu.buildFromTemplate([
        { label: '打开 Mariana', click: () => front(win) },
        { label: '新建窗口', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow(false) },
        { label: '在浏览器中打开', click: () => shell.openExternal(hub.url + '/') },
        { type: 'separator' },
        { label: '选择交付物目录…', click: async () => {
            const choice = await dialog.showOpenDialog(win, { properties: ['openDirectory','createDirectory'],
                title: '选择另存交付物时默认打开的目录', defaultPath: config.data.folder })
            if (!choice.canceled && !config.save({ folder: choice.filePaths[0] }))
                dialog.showErrorBox('无法保存目录', '当前会话仍可使用该目录。')
        } },
        { label: '后台完成通知', type: 'checkbox', checked: state().notifications, click: item => {
            config.save({ notifications: item.checked })
            broadcast()
            updateTray()
        } },
        { label: '打开数据目录', click: async () => {
            const folder = dataDir()
            if (existsSync(folder)) await shell.openPath(folder)
            else await dialog.showMessageBox({ message: '首次保存后会创建本机数据目录。' })
        } },
        { label: '关于 Mariana Desktop', click: () => dialog.showMessageBox({
            title: 'Mariana Desktop', message: 'Mariana Desktop  ' + app.getVersion(),
            detail: '本机工作台   ·   ' + hub.url + '\n关闭主窗口后继续在托盘运行。\n通过托盘菜单退出客户端。'
        }) },
        { type: 'separator' },
        { label: '退出 Mariana', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
    ])
}
function updateTray() { tray.setContextMenu(commands(main)) }
function overlay(dark) {
    return { color: dark ? '#111722' : '#f4f6fa', symbolColor: dark ? '#e2e8f2' : '#273955', height: 41 }
}
function remember() {
    if (!main || main.isDestroyed() || main.isMinimized()) return
    config.save({ bounds: main.getNormalBounds(), maximized: main.isMaximized() })
}
function createWindow(primary, route = '') {
    const displays = [screen.getPrimaryDisplay(), ...screen.getAllDisplays()]
    const bounds = restoreBounds(primary && config.data.bounds, displays)
    const win = new BrowserWindow({
        ...bounds, minWidth: 860, minHeight: 600, show: false, icon,
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#101722' : '#f6f8fc',
        title: 'Mariana Desktop', autoHideMenuBar: true,
        titleBarStyle: 'hidden', titleBarOverlay: overlay(nativeTheme.shouldUseDarkColors),
        webPreferences: {
            preload: path.join(here, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
            webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
        },
    })
    if (primary) {
        main = win
        if (config.data.maximized === true) win.maximize()
        win.on('close', event => {
            if (!tray) return
            event.preventDefault()
            remember()
            win.hide()
        })
        win.on('moved', remember)
        win.on('resized', remember)
    }
    const wc = win.webContents
    const clearDraft = () => unsaved.delete(win)
    win.once('closed', clearDraft)
    wc.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) clearDraft()
    })
    wc.on('render-process-gone', clearDraft)
    if (!primary) {
        let asking = false
        win.on('close', event => {
            if (!unsaved.has(win)) return
            event.preventDefault()
            if (asking || quitInProgress) return
            asking = true
            void dialog.showMessageBox(win, {
                type: 'warning', message: '此窗口有未发送或未保存的内容。',
                detail: '关闭后无法找回本窗口的草稿。',
                buttons: ['继续编辑', '放弃草稿并关闭'], defaultId: 0, cancelId: 0,
            }).then(({response}) => {
                asking = false
                if (response === 1 && !win.isDestroyed()) win.destroy()
            })
        })
    }
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    const block = (event, url) => { if (!trustedPage(url, hub.url)) event.preventDefault() }
    wc.on('will-navigate', block)
    wc.on('will-redirect', block)
    wc.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown' || input.isAutoRepeat || !input.control || input.alt || input.isComposing) return
        if (input.shift && input.code === 'KeyN') { event.preventDefault(); createWindow(false) }
        if (!input.shift && input.code === 'KeyQ') { event.preventDefault(); app.quit() }
        if (!input.shift && input.code === 'KeyW') { event.preventDefault(); win.close() }
    })
    wc.on('render-process-gone', () => {
        if (quitInProgress || win.isDestroyed()) return
        dialog.showMessageBox(win, { message: '工作台页面意外关闭，后台服务仍在运行。', buttons: ['重新加载', '关闭窗口'] })
            .then(({ response }) => { if (!win.isDestroyed() && wc.isCrashed()) response ? win.close() : front(win) })
    })
    let closing = false
    win.on('close', () => { if (!primary || quitInProgress) closing = true })
    win.once('ready-to-show', () => { if (!closing) front(win) })
    void win.loadURL(hub.url + '/' + route).catch(error => {
        if (!closing && !quitInProgress && !win.isDestroyed() && error.code !== 'ERR_ABORTED')
            dialog.showErrorBox('工作台加载失败', '请重新启动 Mariana Desktop。')
    })
    return win
}

function dataDir() { return path.resolve(process.env.MARIANA_HUB_DATA || path.join(app.getPath('home'), '.mariana', 'hub')) }
function handle(name, action) {
    ipcMain.handle('mariana:' + name, (event, ...args) => {
        const win = BrowserWindow.fromWebContents(event.sender)
        if (!win || !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
            !trustedPage(event.senderFrame.url, hub.url)) throw new Error('Invalid desktop sender')
        return action(win, ...args)
    })
}
function registerNotifications() {
    if (!app.isPackaged || process.platform !== 'win32' || profilePath) return
    const shortcut = path.join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/Mariana Desktop.lnk')
    try {
        if (!existsSync(shortcut)) return
        const link = shell.readShortcutLink(shortcut)
        if (link.target.toLowerCase() === process.execPath.toLowerCase() && link.appUserModelId !== appId)
            shell.writeShortcutLink(shortcut, 'update', { appUserModelId: appId })
    } catch { /* The Start menu may be managed by Windows policy. */ }
}
async function boot() {
    registerNotifications()
    config = settings(path.join(app.getPath('userData'), 'desktop.json'))
    Menu.setApplicationMenu(null)
    const ses = session.defaultSession
    ses.setPermissionRequestHandler((_wc, _permission, answer) => answer(false))
    ses.setPermissionCheckHandler(() => false)
    ses.on('will-download', event => event.preventDefault())
    const bin = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.resolve(here, '../../build/vs2022/bin/Release')
    process.env.MARIANA_NODE ||= app.isPackaged ? path.join(bin, 'node.exe') : process.env.npm_node_execpath || 'node.exe'
    const executable = process.env.MARIANA_HUB_HOST || path.join(bin, 'agent-hub-host.exe')
    if (!existsSync(executable)) throw new Error('缺少 agent-hub-host.exe，请构建 Release 宿主。')
    if (!existsSync(path.resolve(here, '../hub/workbench/dist/index.html'))) throw new Error('缺少工作台，请先构建前端。')
    hub = await startHub({ dataDir: dataDir(), port: Number(process.env.MARIANA_HUB_PORT ?? 4317), executable })
    handle('state', win => {
        const result = { ...state(), missingChat: win === main && missingChat }
        if (win === main) missingChat = false
        return result
    })
    handle('remember', (win, id) => {
        if (win !== main || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return
        lastChat = id
        if (state().resume && config.data.lastChat !== id) config.save({ lastChat: id })
    })
    handle('resume', (_win, enabled) => {
        const previous = { resume: config.data.resume, lastChat: config.data.lastChat }
        const saved = config.save({ resume: enabled === true, lastChat: enabled ? lastChat : undefined })
        if (!saved) Object.assign(config.data, previous)
        broadcast()
        return saved
    })
    handle('dirty', (win, dirty) => {
        if (dirty === true) unsaved.add(win)
        else unsaved.delete(win)
    })
    handle('restart', async win => {
        if (status.online || quitInProgress) return
        const { response } = await dialog.showMessageBox(win, { type: 'warning',
            message: '执行宿主已断开，重启客户端以恢复执行？',
            detail: '已保存的历史记录会保留。未保存的草稿将丢失，中断的操作不会自动重发。',
            buttons: ['取消', '重启客户端'], defaultId: 0, cancelId: 0 })
        if (response === 1) void shutdown(true)
    })
    handle('theme', (win, dark) => win.setTitleBarOverlay(overlay(dark === true)))
    handle('menu', win => { commands(win).popup({ window: win }) })
    handle('window', () => { createWindow(false) })
    handle('monitor', () => { createWindow(false, '#hive/all') })
    handle('exportTeam', async (win, id) => {
        const definition = hub.teamDefinition(id)
        if (!definition) return 'failed'
        const choice = await dialog.showSaveDialog(win, {
            title: '导出顺序流程配置', filters: [{ name: 'JSON', extensions: ['json'] }],
            defaultPath: path.join(config.data.folder || app.getPath('home'), id + '.json'),
        })
        if (choice.canceled) return 'cancelled'
        if (!/\.json$/i.test(choice.filePath)) return 'failed'
        try { await writeFile(choice.filePath, JSON.stringify(definition, null, 2), 'utf8'); return 'saved' }
        catch { return 'failed' }
    })
    handle('export', async (win, text) => {
        if (typeof text !== 'string' || Buffer.byteLength(text) > 16777216) return 'failed'
        const choice = await dialog.showSaveDialog(win, {
            title: '另存为本地文本', filters: [{ name: 'Markdown', extensions: ['md'] }, { name: '纯文本', extensions: ['txt'] }],
            defaultPath: path.join(config.data.folder || app.getPath('home'), 'Mariana-' + Date.now() + '.md'),
        })
        if (choice.canceled) return 'cancelled'
        if (!/\.(txt|md)$/i.test(choice.filePath)) return 'failed'
        try { await writeFile(choice.filePath, text, 'utf8'); return 'saved' }
        catch { return 'failed' }
    })
    tray = new Tray(path.join(here, 'assets', 'tray.png'))
    tray.on('click', () => front())
    const saved = config.data.lastChat
    if (state().resume && typeof saved === 'string' && /^[a-f0-9-]{36}$/i.test(saved)) {
        const exists = await hub.hasChat(saved).catch(() => undefined)
        if (exists) lastChat = saved
        if (exists === false) {
            missingChat = true
            config.save({ lastChat: undefined })
        }
    }
    createWindow(true, lastChat ? '#chat/' + lastChat : '')
    updateTray()
    detach = hub.subscribe(({ sync, finished }) => {
        for (const result of finished ?? []) completed.set(result.id, result)
        if (!sync || quitInProgress) return
        invalidate()
        if (sync !== 'project' && sync !== 'chat') return
        // Idle windows have no progress stream. Send only the changed scope,
        // then let each window read the committed records through its own API.
        for (const win of windows()) {
            const wc = win.webContents
            if (!wc.isDestroyed() && trustedPage(wc.getURL(), hub.url)) wc.send('mariana:sync', sync)
        }
    })
    let tick = 0
    poll = setInterval(() => {
        if (++tick % 10 === 0 || status.sequential) invalidate()
    }, 500)
    await refresh()
}
async function shutdown(restart = false) {
    if (quitInProgress) return
    quitInProgress = true
    if (hub) {
        let working
        try {
            working = await hub.unfinished()
        } catch { /* Unknown state must never silently interrupt a worker. */ }
        const dirty = unsaved.size > 0
        if (working !== 0 || dirty) {
            const { response } = await dialog.showMessageBox({ type: 'warning',
                message: working === 0 ? unsaved.size + ' 个窗口有未提交的草稿。' :
                    working === undefined ? '无法确认后台任务是否已结束。' : '还有 ' + working + ' 项工作或团队未结束或未保存。',
                detail: (dirty ? '退出会丢失未发送或未保存的内容。' : '') +
                    (working !== 0 ? '退出将停止本机服务并中断执行。关闭主窗口可在后台继续。' : ''),
                buttons: working === 0 ? ['继续编辑', '放弃草稿并退出'] : ['继续运行', '退出并中断'],
                defaultId: 0, cancelId: 0 })
            if (response !== 1) { quitInProgress = false; front(unsaved.values().next().value ?? main); invalidate(); return }
        }
    }
    remember()
    clearInterval(poll)
    clearTimeout(timer)
    detach?.()
    tray?.destroy()
    tray = undefined
    for (const win of windows()) win.destroy()
    try { await hub?.close() }
    finally {
        if (restart) app.relaunch()
        app.exit(0)
    }
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
    app.on('second-instance', () => front())
    app.on('activate', () => front())
    app.on('window-all-closed', () => {})
    app.on('before-quit', event => {
        event.preventDefault()
        void shutdown()
    })
    app.whenReady().then(boot).catch(error => {
        const occupied = ['EADDRINUSE', 'EACCES'].includes(error.code)
        dialog.showErrorBox('Mariana Desktop 启动失败', occupied
            ? '本地端口或数据目录正在使用。请打开已运行的客户端，或先停止独立 Hub 服务。'
            : '请检查工作台、执行宿主和数据目录。\n' + error.message)
        void shutdown()
    })
}
