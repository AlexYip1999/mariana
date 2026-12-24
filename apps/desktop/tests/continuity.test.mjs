import assert from 'node:assert/strict'
import { client, test, until } from './helpers.mjs'

test('delayed success preserves the next draft and consecutive missed polls recover without a second publish', async t => {
    const { page, api, click, button } = await client(t, { MARIANA_OFFLINE_WORK_MS: '110' })
    await page.evaluate(() => { location.hash = 'teams' })
    const field = page.locator('#dispatch textarea')
    const warning = page.locator('#sync-status')
    await field.fill('第一次发布')
    let publishes = 0, failures = 0, accepted = false
    let release
    const delayed = new Promise(resolve => { release = resolve })
    await page.route('**/api', async route => {
        const { op } = route.request().postDataJSON()
        if (op === 'dispatch') {
            publishes++
            const response = await route.fetch()
            accepted = (await response.json()).ok
            await delayed
            return route.fulfill({ response })
        }
        if (accepted && op === 'status' && failures < 3) {
            failures++
            return route.abort()
        }
        return route.continue()
    })
    try {
        await click('启动并发布')
        await until(() => accepted)
        assert.match(await warning.innerText(), /正在核对发布结果/)
        assert.ok(await page.locator('#dispatch button').isDisabled())
        await field.fill('第二份草稿')
    } finally {
        release()
    }
    await until(() => failures === 3, 12000)
    await warning.filter({ hasText: '暂未更新' }).waitFor()
    assert.ok(await button('停止团队').isDisabled())
    assert.ok(await button('发布任务').isDisabled())
    assert.equal(await button('撤回').count(), 0)
    await warning.waitFor({ state: 'hidden' })
    await page.locator('#history').getByText('已完成').waitFor()
    assert.equal(await field.inputValue(), '第二份草稿')
    assert.ok(await button('发布任务').isEnabled())
    assert.equal(publishes, 1)
    assert.deepEqual((await api('status', { id: 'studio' })).tasks.map(t => t.text), ['第一次发布'])
    await api('stop', { id: 'studio' })
})

test('granting one capability leaves the other blocked, toolbar separates both counts until withdrawal and completion', async t => {
    const { page, api, button, click, capture } = await client(t, { MARIANA_OFFLINE_WORK_MS: '1800' })
    const id = 'review'
    await api('start', { id })
    for (const [task, method, text] of [['order-a','proof','文本校对'], ['order-b','layout','版面审核']]) {
        await api('dispatch', { id, task, method, text })
    }
    const title = button('查看执行中的工作')
    const pick = async text => {
        await title.click()
        await page.locator('.desktop-commands nav button').filter({hasText: text}).click()
    }
    await title.filter({ hasText: '2 项等待条件' }).waitFor()
    assert.doesNotMatch(await title.innerText(), /执行中/)
    await pick('文本校对')
    await until(async () => await page.locator('#task').inputValue() === 'order-a')
    await click('前往触发事件')
    assert.equal(await page.locator('#event [name=method]').inputValue(), 'proof')
    await click('上线')
    await title.filter({ hasText: '1 项执行中 · 1 项等待条件' }).waitFor()
    await capture(page, 'mixed-conditions')
    await pick('版面审核')
    await until(async () => await page.locator('#task').inputValue() === 'order-b')
    await page.locator('#history').getByText(/「layout」能力上线/).waitFor()
    await click('撤回')
    await page.locator('#history').getByText('已撤回').waitFor()
    await page.locator('.desktop-live').getByText('本机在线').waitFor()
    const tasks = (await api('status', { id })).tasks
    assert.equal(tasks.find(t => t.id === 'order-a').stage, 'done')
    assert.equal(tasks.find(t => t.id === 'order-b').stage, 'withdrawn')
    assert.deepEqual(tasks.find(t => t.id === 'order-b').history, [])
    await api('stop', { id })
})
