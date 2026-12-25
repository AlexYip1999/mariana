import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { root } from './launch.mjs'
import { client, test, sleep, until, connection } from './helpers.mjs'

test('host disconnect keeps readable history, exposes recovery and does not replay', async t => {
    const {app, api, state, page, click, open, home} = await client(t, {MARIANA_OFFLINE_WORK_MS:'3000'})
    const {chatId} = await api('chat.create', {name:'本机测试', engine:'offline'})
    const pid = await app.evaluate(() => process.pid)
    const child = JSON.parse(execFileSync('powershell.exe', ['-NoProfile','-Command',
        `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='agent-hub-host.exe'" | Select-Object ProcessId,ExecutablePath,ParentProcessId | ConvertTo-Json -Compress`],
        {encoding:'utf8',windowsHide:true}))
    const expected = process.env.MARIANA_TEST_EXE ? path.join(path.dirname(process.env.MARIANA_TEST_EXE),'resources/bin') :
        path.resolve(root,'../../build/vs2022/bin/Release')
    assert.equal(child.ParentProcessId, pid)
    assert.equal(child.ExecutablePath.toLowerCase(), path.join(expected,'agent-hub-host.exe').toLowerCase())
    assert.ok((await state()).online)
    await api('chat.send',{id:chatId,text:'中断的消息'})
    process.kill(child.ProcessId)
    await until(async () => !(await state()).online)
    await until(async () => (await api('chat.list')).chats[0].messages.at(-1).status === 'failed')
    await assert.rejects(api('chat.send', {id:chatId, text:'未发送'}), /宿主/)
    await app.evaluate(({dialog}) => {
        dialog.showMessageBox = async (_win, options) => { globalThis.warning = options.detail; return {response:0} }
    })
    await click('重启客户端恢复执行')
    await until(() => app.evaluate(() => !!globalThis.warning))
    assert.match(await app.evaluate(() => globalThis.warning), /不会自动重发/)
    assert.equal((await api('chat.list')).chats[0].messages.length, 2)
    assert.ok(!page.isClosed())
    // Capture the handoff to Electron. Reopen via Playwright so the new
    // process remains controlled and uses the same isolated profile.
    const flag = path.join(home,'relaunch.txt')
    await app.evaluate(({app,dialog}, path) => {
        dialog.showMessageBox = async () => ({response:1})
        app.relaunch = () => process.getBuiltinModule('fs').writeFileSync(path,'ready')
    },flag)
    const exited = app.waitForEvent('close',{timeout:20000})
    await click('重启客户端恢复执行')
    await exited
    assert.equal(await readFile(flag,'utf8'),'ready')
    const again = await open()
    await until(() => again.page.evaluate(async () => (await window.marianaDesktop.state()).online))
    await again.page.getByLabel('消息内容').waitFor()
    assert.equal(await again.page.locator('.solo-error').count(), 0)
    const reopened = await connection(new URL(again.page.url()).origin)
    const history = (await reopened('chat.list')).chats[0].messages
    assert.equal(history.length,2)
    assert.equal(history.at(-1).status,'failed')
})

for (const choice of [0, 1]) test('crashed page recovers after ' + (choice ? 'close and reopen' : 'direct reload'),
    {timeout: 145000}, async t => {
    const {app, primary, api, page} = await client(t)
    const {chatId} = await api('chat.create', {name:'崩溃恢复检查',engine:'offline'})
    await page.waitForURL('**/#chat/' + chatId)
    await until(() => primary.evaluate(win => win.isVisible() && !win.webContents.isLoading()))
    await app.evaluate(({dialog}, response) => {
        globalThis.prompts = []
        dialog.showMessageBox = async (...args) => {
            globalThis.prompts.push(args.at(-1).message)
            return {response}
        }
    }, choice)
    // Crash collection on Windows can outlive the usual action timeout. Measure
    // that separately. Only an actual renderer exit starts the UI recovery clock.
    const gone = await primary.evaluate(win => new Promise((resolve, reject) => {
        const wc = win.webContents, pid = wc.getOSProcessId(), start = Date.now()
        const onExit = (_, details) => {
            clearTimeout(timeout)
            resolve({ reason:details.reason, at: Date.now(), elapsed: Date.now() - start, pid })
        }
        const timeout = setTimeout(() => {
            wc.removeListener('render-process-gone', onExit)
            reject(new Error('No renderer exit after 90s, PID ' + pid + ', crashed=' + wc.isCrashed()))
        }, 90000)
        wc.once('render-process-gone', onExit)
        wc.forcefullyCrashRenderer()
    }))
    t.diagnostic('Renderer exit: ' + gone.reason + ' after ' + gone.elapsed + 'ms')
    assert.ok(['crashed','killed','abnormal-exit'].includes(gone.reason))
    assert.deepEqual(await app.evaluate(() => globalThis.prompts), ['工作台页面意外关闭，后台服务仍在运行。'])
    if (choice) {
        await until(() => primary.evaluate(win => !win.isVisible()))
        await app.evaluate(({app}) => app.emit('second-instance'))
    }
    await until(() => primary.evaluate(async (win, pid) => {
        const wc = win.webContents
        if (wc.isCrashed() || wc.isLoading() || !win.isVisible() || wc.getOSProcessId() === pid) return false
        return wc.executeJavaScript(`!!document.querySelector('#tab-chat') && !!document.querySelector('.solo-prompt textarea')`)
            .catch(() => false)
    }, gone.pid), 10000)
    t.diagnostic('New renderer ready: ' + (Date.now() - gone.at) + 'ms after exit')
    assert.equal(await primary.evaluate(win => win.webContents.executeJavaScript('location.hash')), '#chat/' + chatId)
    assert.equal((await api('chat.list')).chats[0].messages.length, 0)
})

for (const duration of ['0','800']) test('one private completion alert per background reply with delay ' + duration, async t => {
    const {api, primary, page, app} = await client(t, {MARIANA_OFFLINE_WORK_MS:duration})
    const {chatId} = await api('chat.create', {name:'通知测试',engine:'offline'})
    await page.waitForURL('**/#chat/' + chatId)
    await app.evaluate(({Notification}) => {
        globalThis.alerts = []
        Notification.isSupported = () => true
        Notification.prototype.show = function() {
            globalThis.alerts.push({title:this.title,body:this.body})
            globalThis.notification = this
        }
    })
    await page.locator('#tab-hive').click()
    await primary.evaluate(w => w.close())
    await until(() => app.evaluate(({BrowserWindow}) => !BrowserWindow.getFocusedWindow()))
    await api('chat.send', {id:chatId,text:'测试内容不应进入通知'})
    const alerts = () => app.evaluate(() => globalThis.alerts)
    await until(async () => (await alerts()).length === 1)
    assert.equal((await api('chat.list')).chats[0].messages.at(-1).status,'done')
    await api('chat.configure',{id:chatId,name:'改变名称',instructions:''})
    await sleep(650)
    assert.deepEqual(await alerts(), [{title:'Mariana Desktop',body:'1 项工作有新结果，点击查看'}])
    await app.evaluate(() => globalThis.notification.emit('click'))
    await page.waitForURL('**/#chat/' + chatId)
    assert.ok(await primary.evaluate(win => win.isVisible()))
})

test('toolbar distinguishes idle teams, running orders and concurrent chat, with working navigation', async t => {
    const {api, state, page, click} = await client(t, {MARIANA_OFFLINE_WORK_MS:'3000'})
    const id = 'studio'
    const team = (await api('index')).teams.find(team => team.id === id)
    assert.ok(team.steps.every(s => s.members.every(m => m.engine === 'offline')))
    const {projectId,groupId} = await api('project.create',{name:'并行项目'})
    const {memberId} = await api('project.add',{projectId,groupId,name:'离线测试',engine:'offline'})
    const {taskId,projects} = await api('project.propose',{projectId,groupId,memberIds:[memberId],text:'项目工单'})
    const {chatId} = await api('chat.create',{name:'单聊',engine:'offline'})
    await api('start',{id})
    try {
        await sleep(200)
        assert.equal((await state()).active,0)
        await api('dispatch',{id, task:'task-offline', text:'离线',method:'build'})
        await until(async () => (await state()).sequential === 1)
        assert.equal((await state()).active,1)
        await click('查看顺序流程')
        await page.waitForURL('**/#teams')
        await api('chat.send',{id:chatId,text:'本机测试'})
        await api('project.approve',{projectId,taskId,revision:projects[0].tasks[0].revision})
        await until(async () => (await state()).active === 3)
        assert.deepEqual((await state()).chats, [chatId])
        await click('查看执行中的工作')
        assert.equal(await page.locator('.desktop-commands nav button').count(),3)
        await page.locator('.desktop-commands nav button').filter({hasText:'Agent 协作'}).click()
        await page.waitForURL('**/#hive/' + taskId)
    } finally { await api('stop',{id}) }
    await until(async () => (await state()).active === 0)
})
