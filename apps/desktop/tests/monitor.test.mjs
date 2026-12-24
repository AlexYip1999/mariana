import assert from 'node:assert/strict'
import test from 'node:test'
import { launch } from './launch.mjs'
import { prepareExercise } from '../../hub/demo-progress.mjs'

test('an idle monitor follows a second window through approval, parallel work, return and replay', { timeout: 60000 }, async t => {
    const { app, page, capture } = await launch(t, { MARIANA_OFFLINE_WORK_MS: '810' })
    const url = new URL(page.url()).origin
    const chat = await prepareExercise({ url })
    await page.keyboard.press('Alt+2')
    const next = app.waitForEvent('window', { timeout: 8000 })
    await page.getByRole('button', { name: '在独立窗口监看' }).click()
    const monitor = await next
    monitor.setDefaultTimeout(14000)
    await monitor.waitForURL(url + '/#hive/all')
    await monitor.getByRole('tab', { name: 'Agent 协作', selected: true }).waitFor()
    await monitor.getByRole('heading', { name: '全局协作', exact: true }).waitFor()
    await monitor.locator('.hive-queue > button').waitFor()
    await page.goto(chat)
    await page.reload()
    await page.getByLabel('消息内容').fill('个人草稿')
    await page.getByRole('button', { name: '批准并开工' }).click()
    const primary = await app.browserWindow(page)
    await primary.evaluate(win => win.close())
    assert.equal(await primary.evaluate(win => win.isVisible()), false)
    await monitor.locator('.hive-agent[data-state=running]').nth(1).waitFor()
    assert.doesNotMatch(await monitor.locator('.hive-map').innerText(), /审计员|个人草稿/)
    await capture(monitor, 'network')
    // Cancelling a real quit must leave both the active task and the host intact.
    const prompt = await app.evaluate(({ dialog, app }) => new Promise(resolve => {
        dialog.showMessageBox = async options => {
            resolve([options.defaultId, options.buttons[0]])
            return { response: 0 }
        }
        app.quit()
    }))
    assert.deepEqual(prompt, [0, '继续运行'])
    await monitor.bringToFront()
    await monitor.keyboard.press('Control+,')
    const click = name => monitor.getByRole('button', { name, exact: true }).click()
    await click('深色')
    await click('松石')
    await click('关闭设置')
    await monitor.locator('.hive-events li[data-kind=returned] button').first().click()
    await monitor.getByRole('button', { name: '回放协作' }).waitFor()
    assert.equal(await monitor.locator('.task-route .odc-node').count(), 3)
    const reruns = await monitor.locator('.hive-participants button[data-reworked=true]').allTextContents()
    assert.ok(reruns.some(text => text.includes('文案编辑')))
    assert.ok(reruns.some(text => text.includes('测试工程师')))
    assert.ok(reruns.every(text => !text.includes('视觉设计师')))
    assert.equal(await monitor.locator('.hive-events li').count(), 23)
    await click('回放协作')
    await monitor.getByRole('slider', { name: '协作回放进度' }).fill('6')
    assert.equal(await monitor.locator('.hive-participants button[data-state=running]').count(), 2)
    await capture(monitor, 'replay-dark')
    const monitorWindow = await app.browserWindow(monitor)
    await monitorWindow.evaluate(win => {
        win.unmaximize()
        win.setBounds({ x: 20, y: 24, width: 860, height: 600 })
    })
    await monitor.waitForFunction(() => innerWidth === 860 && innerHeight === 600 &&
        document.querySelector('.hive-player p').getBoundingClientRect().bottom <= innerHeight)
    assert.equal(await monitor.getByRole('slider', { name:'协作回放进度' }).inputValue(), '6')
    await capture(monitor, 'replay-compact')
    await monitor.waitForFunction(async () => !(await window.marianaDesktop.state()).active)
    await primary.evaluate(win => win.show())
    assert.equal(await page.getByLabel('消息内容').inputValue(), '个人草稿')
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
})
