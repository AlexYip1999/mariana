import assert from 'node:assert/strict'
import test from 'node:test'
import { launch } from './launch.mjs'
import { startHub } from '../../hub/server.mjs'
import { restoreBounds, trustedPage, summarize } from '../state.mjs'

test('bounds recover after a display is removed, IPC requires the local root document', () => {
    const screens = [{workArea: {x:0, y:0, width:1366, height:768}}]
    assert.deepEqual(restoreBounds({x:2000, y:50, width:1150, height:760}, screens), {width:1366, height:768})
    assert.deepEqual(restoreBounds({x:-10, y:50, width:1150, height:760}, screens), {x:0, y:8, width:1150, height:760})
    const home = 'http://127.0.0.1:4317'
    assert.ok(trustedPage(home + '/#hive/all', home))
    for (const url of [home + '/api', home + '/?foo', 'file:///test', 'http://127.0.0.1:4318/', 'about:blank']) {
        assert.equal(trustedPage(url, home), false)
    }
})

test('execution totals include planning, chat and sequential orders, excluding idle teams and old results', () => {
    const next = summarize({ tasks: [{stage:'planning'}, {stage:'done'}, {stage:'review'}],
        replies:[{stage:'running',chatId:'a'}], sequential:1, startedTeams:2, hostOnline:true, incomplete:false })
    assert.deepEqual(next, {active:3, waiting:1, sequential:1, projects:1, chats:['a'], online:true, incomplete:false,
        orders:[], missions:[{stage:'planning'}], conversations:[{id:'a',name:undefined}]})
})

test('paused project decisions count as waiting without consuming running slots', () => {
    const tasks = ['pending','review','contract_ready','verification_error','clarification_required',
        'waiting_human_review','done','withdrawn'].map(stage => ({ stage }))
    const summary = summarize({ tasks, replies: [], sequential: 0, startedTeams: 0 })
    assert.equal(summary.waiting, 6)
    assert.equal(summary.active, 0)
})

test('real client owns one host, hides to tray, isolates other windows and releases the port', {timeout:60000}, async t => {
    const { app, page, open, capture, env } = await launch(t)
    const url = new URL(page.url()).origin
    // A Web instance on a different port must not open this client's store.
    await assert.rejects(startHub({ port: 0, dataDir: env.MARIANA_HUB_DATA }), { code: 'EADDRINUSE' })
    const desktop = await page.evaluate(async () => [typeof window.require, typeof window.process,
        await window.marianaDesktop.state(), !!window.open('about:blank')])
    assert.equal(desktop[0], 'undefined')
    assert.equal(desktop[1], 'undefined')
    assert.equal(desktop[2].online, true)
    assert.equal(desktop[3], false)
    const primary = await app.browserWindow(page)
    await primary.evaluate(win => { win.unmaximize(); win.setBounds({x:30, y:30, width:1100, height:704}) })
    await capture(page,'startup')
    await page.evaluate(() => window.marianaDesktop.newWindow())
    await page.waitForFunction(() => document.readyState === 'complete')
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 2)
    await app.evaluate(({ BrowserWindow },id) => BrowserWindow.getAllWindows().find(w => w.id !== id).close(),
        await primary.evaluate(w => w.id))
    await primary.evaluate(win => win.close())
    assert.equal(await primary.evaluate(win=>win.isVisible()), false)
    assert.equal((await fetch(url)).status, 200)
    await app.evaluate(({ app }) => app.emit('second-instance'))
    assert.equal(await primary.evaluate(win=>win.isVisible()), true)
    const bounds = await primary.evaluate(win => win.getNormalBounds())
    await app.close()
    await assert.rejects(fetch(url))
    const second = await open()
    const restored = await second.app.browserWindow(second.page)
    assert.deepEqual(await restored.evaluate(w => w.getNormalBounds()), bounds)
})
