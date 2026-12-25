import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { client, test, until, join } from './helpers.mjs'

test('accepted first and subsequent turns recover from lost responses and a later identical turn is intentional', async t => {
    const { page, api, click, startChat } = await client(t)
    const attempts = []
    const {chatId} = await api('chat.create', {name:'初始对话', engine:'offline'})
    const input = page.getByLabel('消息内容')
    await page.waitForURL('**/#chat/' + chatId)
    await page.route('**/api', async route => {
        const { op, requestId } = route.request().postDataJSON()
        if (['chat.start', 'chat.send'].includes(op)) {
            attempts.push({ op, requestId })
            if (attempts.length <= 2) {
                const reply = await (await route.fetch()).json()
                assert.ok(reply.ok && requestId)
                return route.abort('failed')
            }
        }
        return route.continue()
    })
    const id = await startChat('新建校对')
    const { chats } = await api('chat.list')
    assert.equal(chats.length, 2)
    const first = chats.find(c => c.id === id)
    assert.deepEqual([first.title, first.titleSource, first.name, first.messages.length], ['新建校对', 'auto', '助手', 2])
    assert.equal(first.messages[0].requestId, attempts[0].requestId)
    await until(() => input.isEditable())
    for (const count of [4, 6]) {
        await input.fill('核对材料')
        await click('发送消息')
        await until(async () => {
            const {messages} = (await api('chat.list')).chats.find(c => c.id === id)
            return messages.length === count && messages.at(-1).status === 'done'
        })
        await until(async () => await input.inputValue() === '')
        await until(() => input.isEditable())
        assert.equal(await page.locator('.solo-error').count(), 0)
    }
    assert.deepEqual(attempts.map(a => a.op), ['chat.start', 'chat.send', 'chat.send'])
    assert.notEqual(attempts[1].requestId, attempts[2].requestId)
})

test('two desktop editors merge independent fields and preserve a conflicting draft from another API client', async t => {
    const {page, other, api, click, button} = await client(t)
    const {chatId: id} = await api('chat.create', {name:'审阅文案', engine:'offline', instructions:'初始职责'})
    await click('对话配置')
    const b = await other()
    await click('对话配置', b)
    await page.getByLabel('岗位职责').fill('新职责')
    await click('保存配置')
    await page.locator('.solo-prompt').waitFor()
    await b.getByLabel('对话标题').fill('新名称')
    await click('保存配置', b)
    await b.locator('.solo-prompt').waitFor()
    const latest = (await api('chat.list')).chats[0]
    assert.deepEqual([latest.title,latest.name,latest.instructions], ['新名称','审阅文案','新职责'])
    await click('对话配置', b)
    await b.getByLabel('岗位职责').fill('我的草稿')
    await api('chat.configure', {id, title:latest.title, instructions:'另一客户端'})
    await button('保留我的修改', b).waitFor()
    assert.ok(await button('保存配置', b).isDisabled())
    assert.equal(await b.getByLabel('岗位职责').inputValue(), '我的草稿')
    await click('保留我的修改', b)
    await click('保存配置', b)
    await b.locator('.solo-prompt').waitFor()
    assert.equal((await api('chat.list')).chats[0].instructions, '我的草稿')
})

test('browser and desktop editors share the same configuration guard, independent of new messages', async t => {
    const {page, url, api, click, button} = await client(t)
    const {chatId:id} = await api('chat.create', {name:'原名称', instructions:'原职责'})
    await click('对话配置')
    const browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'msedge'})
    t.after(() => browser.close())
    const web = await browser.newPage()
    web.setDefaultTimeout(10000)
    await web.goto(url + '/#chat/' + id)
    await click('对话配置',web)
    await web.getByLabel('岗位职责').fill('浏览器修改')
    await page.getByLabel('岗位职责').fill('客户端修改')
    await click('保存配置')
    await page.getByLabel('消息内容').waitFor()
    await click('保存配置',web)
    await button('加载最新配置',web).waitFor()
    assert.equal(await web.getByLabel('岗位职责').inputValue(),'浏览器修改')
    await click('加载最新配置',web)
    await api('chat.send',{id,text:'一轮对话'})
    await until(async () => (await api('chat.list')).chats[0].messages.at(-1).status === 'done')
    await web.getByLabel('对话标题').fill('新名称')
    await click('保存配置',web)
    await web.getByLabel('消息内容').waitFor()
    const [saved] = (await api('chat.list')).chats
    assert.deepEqual([saved.title,saved.name,saved.instructions,saved.messages.length], ['新名称','原名称','客户端修改',2])
})

for (const source of ['project', 'chat', 'sequence']) test('quit guard with damaged storage and active ' + source, async t => {
    const temp = await realpath(await mkdtemp(join(tmpdir(),'mariana-partial-')))
    await writeFile(join(temp, source === 'chat' ? 'projects.json' : 'chats.json'), '{')
    const {app, api, page} = await client(t, {MARIANA_HUB_DATA:temp, MARIANA_OFFLINE_WORK_MS:'3000'})
    t.after(() => rm(temp, {recursive:true, force:true, maxRetries:4}))
    if (source === 'project') {
        const {projectId, groupId} = await api('project.create', {name:'测试项目', assistant:{name:'项目助理'}})
        const scope = {projectId, groupId}
        const {memberId} = await api('project.add', {...scope, name:'校对', engine:'offline'})
        const {projects, taskId} = await api('project.propose', {...scope, text:'测试退出确认', memberIds:[memberId]})
        await api('project.approve', {...scope, taskId, revision:projects[0].tasks[0].revision})
        assert.equal((await api('project.list')).projects[0].tasks[0].stage, 'running')
    } else if (source === 'chat') {
        const {chatId} = await api('chat.create', {name:'离线会话', engine:'offline'})
        await api('chat.send', {id:chatId, text:'进行中'})
    } else {
        await api('start', {id:'studio'})
    }
    await app.evaluate(({app,dialog}) => {
        globalThis.guard = null
        dialog.showMessageBox = async opts => {
            globalThis.guard = opts
            return {response:0}
        }
        app.quit()
    })
    await until(() => app.evaluate(() => !!globalThis.guard))
    assert.equal(await app.evaluate(() => globalThis.guard.buttons[globalThis.guard.defaultId]), '继续运行')
    assert.ok(!page.isClosed())
    assert.ok(await api('index'))
})
