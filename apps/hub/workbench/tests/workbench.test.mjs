import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { startHub } from '../../server.mjs'
import { prepareExercise } from '../../demo-progress.mjs'

// Keep the browser process warm. Each test still gets a fresh, isolated
// browser context, local Hub, port and data directory.
let browser
test.after(async () => { await browser?.close() })

async function workbench(t, launch = startHub) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-workbench-')))
    const dataDir = path.join(home, 'hub')
    const skill = path.join(home, '.agents', 'skills', 'replay-check')
    await mkdir(skill, { recursive: true })
    await writeFile(path.join(skill, 'SKILL.md'), 'PRIVATE_REPLAY_SKILL')
    const hub = await launch({ home, dataDir, port: 0 })
    const token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1]
    const api = async (op, fields = {}) => {
        const response = await fetch(hub.url + '/api', { method: 'POST', body: JSON.stringify({ op, ...fields }),
            headers: { origin: hub.url, 'x-hub-token': token, 'content-type': 'application/json' } })
        const result = await response.json()
        assert.ok(result.ok, result.error)
        return result.data
    }
    let context
    t.after(async () => {
        await context?.close()
        await hub.close()
        await rm(home, { recursive: true, force: true, maxRetries: 3 })
    })
    if (!browser?.isConnected()) {
        browser = await chromium.launch(process.env.CHROME_PATH
            ? { executablePath: process.env.CHROME_PATH }
            : { channel: 'chrome' })
    }
    context = await browser.newContext({ viewport: { width: 1400, height: 884 } })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    page.setDefaultNavigationTimeout(30000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
    const click = name => button(name).click()
    const tab = name => page.getByRole('tab', { name, exact: true })
    const switchTo = name => tab(name).click()
    const dialog = page.getByRole('dialog')
    const capture = async name => {
        if (process.env.WORKBENCH_SCREENSHOTS) {
            await mkdir(process.env.WORKBENCH_SCREENSHOTS, { recursive: true })
            await page.screenshot({ path: path.join(process.env.WORKBENCH_SCREENSHOTS, name + '.png') })
        }
    }
    const create = async (noun, name) => {
        await dialog.locator('input[name="name"]').fill(name)
        await button('创建' + noun, dialog).click()
        await dialog.waitFor({ state: 'hidden' })
    }
    const addMember = async (name, skills = '', instructions = '') => {
        await click('添加岗位')
        await dialog.locator('input[name="memberName"]').fill(name)
        if (skills) await dialog.locator('input[name="skills"]').fill(skills)
        if (instructions) await dialog.locator('textarea[name="instructions"]').fill(instructions)
        await button('添加岗位', dialog).click()
        await dialog.waitFor({ state: 'hidden' })
    }
    const createProjectTeam = async () => {
        await button('新建项目', page.getByLabel('项目与任务')).click()
        await dialog.getByRole('checkbox').check()
        const autoProject = '回放交付'
        await create('项目', autoProject)
        for (const [group, member, skills] of [
            ['技术组', '开发工程师', '功能开发、编程'],
            ['内容组', '文案编辑', '文案、撰写'],
            ['验收组', '测试员', '测试、验收'],
        ]) {
            await click('新建工作组')
            await create('工作组', group)
            await addMember(member, skills)
            await button(autoProject, page.locator('.project-org-heading')).click()
        }
        return autoProject
    }
    return { page, dataDir, hub, errors, capture, button, click, tab, switchTo, dialog, create, addMember,
        createProjectTeam, api }
}

test('new conversations start in the composer and keep automatic or edited titles separate from the Agent', async t => {
    const { page, hub, api, click, button, errors } = await workbench(t)
    const input = page.getByLabel('消息内容', { exact: true })
    const writes = []
    page.on('request', request => {
        if (!request.url().endsWith('/api')) return
        const { op } = request.postDataJSON()
        if (op.startsWith('chat.') && op !== 'chat.list') writes.push(op)
    })
    await page.goto(hub.url)
    await click('新建对话')
    await page.locator('textarea[aria-label="消息内容"]:focus').waitFor()
    assert.ok(await button('发送消息').isDisabled())
    assert.equal(await button('创建对话').count(), 0)
    assert.equal(await page.getByLabel('对话名称').count(), 0)
    assert.ok(await page.getByLabel('Agent 名称（可选）').isHidden())
    await input.fill('尚未决定要不要发送')
    await click('取消')
    assert.equal(await input.inputValue(), '')
    assert.deepEqual((await api('chat.list')).chats, [])
    assert.deepEqual(writes, [])

    await input.fill('核对回放\n  的验收结果')
    await input.press('Enter')
    await button('打开对话 核对回放 的验收结果').waitFor()
    await page.getByRole('log').getByText(/离线模拟 · 已收到/).waitFor()
    assert.deepEqual(writes, ['chat.start'])
    const { chats: [first] } = await api('chat.list')
    assert.equal(first.name, '助手')
    assert.equal(first.titleSource, 'auto')
    assert.equal(first.messages.length, 2)
    await click('对话配置')
    await page.getByLabel('对话标题').fill('发布前验收')
    await click('保存配置')
    await button('打开对话 发布前验收').waitFor()
    await input.fill('继续检查异常分支')
    await click('发送消息')
    await page.getByRole('log').getByText(/离线模拟 · 已收到/).nth(1).waitFor()
    await page.reload()
    await button('打开对话 发布前验收').waitFor()
    const { chats } = await api('chat.list')
    assert.equal(chats.length, 1)
    const [saved] = chats
    assert.deepEqual([saved.id, saved.title, saved.titleSource, saved.name, saved.messages.length],
        [first.id, '发布前验收', 'manual', first.name, 4])
    assert.deepEqual(errors, [])
})

test('late chat acknowledgements clear only their own draft and retry after reload is idempotent', async t => {
    const { page, hub, click, dataDir, api } = await workbench(t)
    const input = page.getByLabel('消息内容')
    await api('chat.create', { name: '已有对话', engine: 'offline' })
    await page.goto(hub.url)
    await input.waitFor()
    let blocked = false
    const keys = []
    await page.route('**/api', async route => {
        const { op, requestId } = route.request().postDataJSON()
        if (op === 'chat.list' && blocked) return route.abort('failed')
        if (op === 'chat.start' || op === 'chat.send') {
            keys.push(requestId)
            if (keys.length <= 3) {
                assert.ok((await (await route.fetch()).json()).ok)
                blocked = true
                return route.abort('failed')
            }
        }
        return route.continue()
    })
    const uncertain = page.getByText(/未能确认提交结果/)
    const recover = async () => {
        await uncertain.waitFor()
        await page.locator('.solo-error').getByText('重试',{exact:true}).waitFor()
        blocked = false
        await page.locator('.solo-error').getByText('重试',{exact:true}).click()
        await uncertain.waitFor({state:'hidden'})
    }
    await click('新建对话')
    await input.fill('延迟确认')
    await click('发送消息')
    await recover()
    await page.locator('.solo-header h1').filter({hasText:'延迟确认'}).waitFor()
    await input.fill('第一轮')
    await click('发送消息')
    await uncertain.waitFor()
    await input.fill('刚输入的新草稿')
    await recover()
    assert.equal(await input.inputValue(),'刚输入的新草稿')
    await input.fill('相同内容重试')
    await click('发送消息')
    await uncertain.waitFor()
    blocked = false
    await page.reload()
    await input.fill('相同内容重试')
    await click('发送消息')
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="消息内容"]')?.value === '')
    assert.equal(keys.length,4)
    assert.ok(keys[2] && keys[2] === keys[3])
    const {chats} = JSON.parse(await readFile(path.join(dataDir,'chats.json'),'utf8'))
    assert.equal(chats.length,2)
    assert.equal(chats[0].requestId, undefined)
    assert.equal(chats[0].messages[0].requestId, keys[0])
    assert.deepEqual(chats[0].messages.filter(m => m.role === 'user').map(m => m.text), ['延迟确认','第一轮','相同内容重试'])
})

test('two browser pages merge a rename with a brief change and keep a stale conflicting edit', async t => {
    const {page, hub, click, button, api} = await workbench(t)
    const { chatId } = await api('chat.create', { name: '原始角色', engine: 'offline' })
    await page.goto(hub.url + '/#chat/' + chatId)
    await page.getByLabel('消息内容').waitFor()
    await click('对话配置')
    const b = await page.context().newPage()
    await b.goto(page.url())
    await button('对话配置', b).click()
    await page.getByLabel('岗位职责').fill('第一份职责')
    await click('保存配置')
    await page.getByLabel('消息内容').waitFor()
    await b.getByLabel('对话标题').fill('新名称')
    await button('保存配置', b).click()
    await b.getByLabel('消息内容').waitFor()
    await button('对话配置', b).click()
    assert.equal(await b.getByLabel('岗位职责').inputValue(), '第一份职责')
    await b.getByLabel('岗位职责').fill('待核对的草稿')
    await click('对话配置')
    await page.getByLabel('岗位职责').fill('已提交的职责')
    await click('保存配置')
    await page.getByLabel('消息内容').waitFor()
    if (await button('保存配置',b).isEnabled()) await button('保存配置',b).click()
    await button('加载最新配置', b).waitFor()
    assert.equal(await b.getByLabel('岗位职责').inputValue(),'待核对的草稿')
    await button('加载最新配置',b).click()
    assert.equal(await b.getByLabel('岗位职责').inputValue(),'已提交的职责')
    assert.equal(await b.getByLabel('对话标题').inputValue(),'新名称')
})

test('handover a lead, release a seat and reopen a read-only project archive', async t => {
    const { page, hub, errors, click, button, create, dialog, addMember } = await workbench(t)
    await page.goto(hub.url + '/#team')
    await button('新建项目', page.getByLabel('项目与任务')).click()
    await create('项目', '存档验证')
    await addMember('原负责人')
    await addMember('新负责人')
    await click('查看原负责人')
    page.once('dialog', d => d.accept())
    await click('移出岗位')
    await button('查看原负责人').waitFor({ state: 'detached' })
    assert.match(await button('查看新负责人').innerText(), /项目助理/)
    await click('从这里开始任务')
    await click('助理拆单')
    await page.getByRole('textbox', { name: '任务内容' }).fill('核对离线交付')
    await button('生成开工方案').click()
    await click('批准并开工')
    await click('验收通过')
    await page.getByText('已验收的交付', { exact: true }).waitFor()
    await click('项目组织')
    page.once('dialog', d => d.accept())
    await click('归档已结束任务')
    await page.locator('.project-window-session').waitFor({ state: 'detached' })
    page.once('dialog', d => d.accept())
    await click('归档项目')
    await page.getByText('创建你的第一个项目').waitFor()
    await page.reload()
    await click('查看归档')
    await dialog.getByRole('button', { name: /存档验证.*任务归档/ }).click()
    await dialog.getByText(/核对离线交付/).first().click()
    await dialog.getByText(/simulated:/).first().waitFor()
    assert.equal(await button('批准并开工', dialog).count(), 0)
    assert.deepEqual(errors, [])
})

test('two tabs require fresh planner consent and a lost acknowledgement reuses the same task after reload',
    { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
        const { page, hub, dataDir, errors, click, button } = await workbench(t, async options => {
            const name = '@agentclientprotocol/codex-acp'
            const adapter = path.join(options.home, 'node_modules', name)
            await mkdir(adapter, { recursive: true })
            await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }))
            await copyFile(new URL('../../tests/fixtures/role-acp.mjs', import.meta.url), path.join(adapter, 'index.mjs'))
            const env = process.env
            try {
                process.env = { SystemRoot: env.SystemRoot, TMP: options.home, TEMP: options.home,
                    MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: options.home }
                return await startHub({ ...options, executable: env.MARIANA_HUB_HOST })
            } finally { process.env = env }
        })
        const token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1]
        const create = await fetch(hub.url + '/api', { method: 'POST',
            headers: { origin: hub.url, 'x-hub-token': token, 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'project.create', name: '教材', assistant: { name: '助理', engine: 'codex' } }) })
        assert.ok((await create.json()).ok)
        const stored = async () => JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')).projects[0]
        const second = await page.context().newPage()
        await second.goto(hub.url + '/#team')
        await button('添加岗位', second).click()
        const editor = second.getByRole('dialog')
        await editor.locator('input[name="memberName"]').fill('editor')
        await editor.locator('input[name="skills"]').fill('校对')
        await editor.locator('textarea[name="instructions"]').fill('WORKER_ONLY')

        const prompts = [], sent = []
        let committed
        page.on('dialog', async dialog => { prompts.push(dialog.message()); await dialog.accept() })
        await page.route('**/api', async route => {
            const input = route.request().postDataJSON()
            if (input.op !== 'project.auto') return route.continue()
            sent.push(input)
            if (sent.length === 1) {
                // The first tab has confirmed. Commit the other tab's new seat
                // before allowing that confirmed request to reach the server.
                await button('添加岗位', editor).click()
                await editor.waitFor({ state: 'hidden' })
            } else if (sent.length === 2) {
                const accepted = await (await route.fetch()).json()
                assert.ok(accepted.ok, accepted.error)
                committed = accepted.data.taskId
                return route.abort('failed')
            }
            return route.continue()
        })
        await page.goto(hub.url + '/#team')
        await click('从这里开始任务')
        await click('助理拆单')
        const draft = page.getByRole('textbox', { name: '任务内容' })
        await draft.fill('PROOFREAD')
        const refreshed = page.waitForResponse(r => sent.length === 1 && r.url().endsWith('/api') &&
            r.request().postDataJSON().op === 'project.list')
        await click('生成开工方案')
        await page.getByText(/岗位目录已变化/).waitFor()
        await refreshed
        assert.equal(await draft.inputValue(), 'PROOFREAD')
        assert.deepEqual((await stored()).tasks, [])
        assert.doesNotMatch(prompts[0], /editor/)
        const lost = page.waitForEvent('requestfailed', r => r.url().endsWith('/api') && r.postDataJSON().op === 'project.auto')
        await click('生成开工方案')
        await lost
        assert.match(prompts[1], /editor.*校对/)
        assert.doesNotMatch(prompts[1], /WORKER_ONLY/)
        assert.notEqual(sent[0].plannerRevision, sent[1].plannerRevision)
        assert.equal((await stored()).tasks.length, 1)

        await page.reload()
        await click('助理拆单')
        await draft.fill('PROOFREAD')
        const replay = page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().op === 'project.auto')
        await click('生成开工方案')
        const reply = (await (await replay).json()).data
        assert.equal(reply.replayed, true)
        assert.equal(reply.taskId, committed)
        assert.equal(sent[2].requestId, sent[1].requestId)
        await button('批准并开工').waitFor()
        assert.equal((await stored()).tasks.length, 1)

        // After acknowledgement, intentionally creating the same goal is valid.
        await click('项目组织')
        await click('从这里开始任务')
        await click('助理拆单')
        await draft.fill('PROOFREAD')
        await click('生成开工方案')
        await button('批准并开工').waitFor()
        assert.notEqual(sent[3].requestId, sent[2].requestId)
        assert.equal((await stored()).tasks.length, 2)
        assert.deepEqual(errors.filter(e => !/Failed to load resource.*(400|ERR_FAILED)/.test(e)), [])
    })

test('changed skills block stale approval until the user has reviewed a newly matched seat', async t => {
    const { page, hub, errors, click, button, create, addMember } = await workbench(t)
    await page.goto(hub.url + '/#team')
    await button('新建项目', page.getByLabel('项目与任务')).click()
    await create('项目', '重新匹配')
    await addMember('甲', '声学建模')
    await addMember('乙', '声学建模')
    await click('从这里开始任务')
    await click('助理拆单')
    await page.getByRole('textbox', { name: '任务内容' }).fill('声学建模')
    await click('生成开工方案')
    const summary = page.getByRole('region', { name: '开工方案' }).locator('summary').first()
    const initial = (await summary.innerText()).includes('甲') ? '甲' : '乙'
    const next = initial === '甲' ? '乙' : '甲'
    await click('项目组织')
    await click('查看' + initial)
    await page.locator('.seat-skills input').fill('文档')
    const saved = page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().op === 'project.skills')
    await click('保存能力')
    assert.ok((await (await saved).json()).ok)
    await page.locator('.project-window-session').click()
    await page.getByText(/分派依据已过期/).waitFor()
    assert.ok(await button('批准并开工').isDisabled())
    await click('提出修改')
    await page.getByLabel('修改意见').fill('请按最新能力重新匹配')
    await click('重新拟单')
    await summary.getByText(next, { exact: false }).waitFor()
    assert.ok(await button('批准并开工').isEnabled())
    await click('批准并开工')
    await click('验收通过')
    await page.getByText('已验收的交付', { exact: true }).waitFor()
    assert.deepEqual(errors, [])
})

test('six tabs keep fixed flows secondary and the same inbox can open tasks across projects', { timeout: 45000 }, async t => {
    const { page, hub, errors, click, tab, switchTo, capture, create, dialog, button } = await workbench(t)
    await prepareExercise(hub)
    await page.goto(hub.url + '/#teams')
    await page.locator('#team').waitFor()
    const bar = page.getByRole('tablist', { name: '工作台' })
    assert.deepEqual(await bar.getByRole('tab').evaluateAll(tabs => tabs.map(t => t.getAttribute('aria-label'))),
        ['会话', 'Agent 协作', '组织管理', '终端', '技能库', '角色记忆'])
    assert.equal(await tab('组织管理').getAttribute('aria-selected'), 'true')
    assert.equal(await tab('组织管理').getAttribute('aria-controls'), 'panel-tools')
    await click('返回组织管理')
    await tab('组织管理').press('ArrowRight')
    await page.locator('[data-engine="codex"]').waitFor()
    assert.equal(await tab('终端').getAttribute('aria-selected'), 'true')
    await tab('终端').press('ArrowLeft')
    await page.locator('.project-window-attention-toggle').waitFor()
    const sidebar = page.getByLabel('项目与任务')
    await button('新建项目', sidebar).click()
    await create('项目', '无待办项目')
    const projectUrl = page.url()
    await page.getByRole('link', { name: '顺序流程' }).click()
    await button('新建流程').waitFor()
    await click('返回组织管理')
    await sidebar.getByRole('button', { name: '无待办项目', exact: true }).waitFor()
    assert.equal(page.url(), projectUrl)
    await page.locator('.project-window-attention-toggle').click()
    const item = dialog.locator('.project-window-inbox-item')
    assert.equal(await item.count(), 1)
    assert.match(await item.innerText(), /产品发布 · 实时演练/)
    await capture('global-inbox')
    await item.click()
    await button('批准并开工').waitFor()
    assert.ok(page.url() !== projectUrl)
    await page.setViewportSize({ width: 320, height: 830 })
    const actions = page.locator('.project-window-actions')
    assert.ok(await actions.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth))
    await actions.locator('.project-window-attention-toggle').click()
    await item.click()
    await button('返回会话').click()
    await page.locator('.team-turn[data-stage=pending]').waitFor()
    await capture('six-tabs')
    for (const width of [320, 360, 390, 600, 768]) {
        await page.setViewportSize({ width, height: 830 })
        assert.ok(await bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'nav fits ' + width)
        assert.equal(await bar.locator('button span:visible').count(), 6)
        if (width === 390) await capture('six-tabs-mobile')
    }
    await switchTo('技能库')
    const scope = page.locator('#scope')
    await scope.waitFor()
    assert.ok(await scope.evaluate(el => el.selectedOptions[0].parentElement.label === '共享 Agent'))
    assert.deepEqual(errors, [])
})

test('conversation search, status filters and task navigation preserve the selected chat and its draft', async t => {
    const { page, hub, button, click, tab, errors } = await workbench(t)
    const teamUrl = await prepareExercise(hub)
    await page.goto(teamUrl)
    const turn = page.locator('.team-turn[data-stage=pending]')
    await turn.waitFor()
    const id = await turn.getAttribute('data-task-id')
    await click('新建对话')
    const draft = page.getByLabel('消息内容', { exact: true })
    await draft.fill('回放核对')
    await click('发送消息')
    await page.getByRole('log').getByText(/离线模拟 · 已收到/).waitFor()
    await draft.fill('保留在单聊里的草稿')
    const chatUrl = page.url()
    await tab('会话').press('ArrowDown')
    assert.equal(await tab('Agent 协作').getAttribute('aria-selected'), 'true')
    await tab('Agent 协作').press('ArrowDown')
    assert.equal(await tab('组织管理').getAttribute('aria-selected'), 'true')
    await tab('组织管理').press('ArrowUp')
    await tab('Agent 协作').press('ArrowUp')
    assert.equal(await tab('会话').getAttribute('aria-selected'), 'true')

    const sidebar = page.getByLabel('对话侧栏', { exact: true })
    const search = sidebar.getByRole('searchbox', { name: '搜索会话' })
    const rows = sidebar.getByRole('button', { name: /^打开对话 / })
    const lead = button('打开对话 交付主管', sidebar)
    await click('收起会话列表')
    assert.ok(await sidebar.isHidden())
    await page.keyboard.press('Control+k')
    assert.ok(await search.evaluate(el => el === document.activeElement))
    await search.fill('主管')
    assert.equal(await rows.count(), 1)
    assert.ok(await lead.isVisible())
    await search.fill('离线模拟')
    assert.equal(await rows.count(), 2)
    await search.press('Escape')
    assert.equal(await search.inputValue(), '')
    await button('待处理', sidebar).click()
    assert.equal(await rows.count(), 1)
    assert.ok(await lead.isVisible())
    await search.fill('回放')
    assert.equal(await rows.count(), 0)
    await button('清除筛选', sidebar).click()
    assert.equal(await rows.count(), 2)
    assert.equal(await search.inputValue(), '')
    await button('进行中', sidebar).click()
    assert.equal(await rows.count(), 0)
    assert.equal(page.url(), chatUrl)
    assert.equal(await draft.inputValue(), '保留在单聊里的草稿')

    await button('全部', sidebar).click()
    await lead.click()
    const overview = page.getByRole('complementary', { name: '协作概览' })
    await overview.waitFor()
    await overview.getByRole('button', { name: /查看分工 .*发布经理/ }).click()
    assert.match(await overview.getByLabel('岗位分工').innerText(), /核对修订结果，汇总发布材料/)
    await click('收起协作概览')
    assert.ok(await overview.isHidden())
    await click('展开协作概览')
    assert.equal(await overview.getByLabel('岗位分工').count(), 0)
    await click('收起任务')
    assert.ok(await button('批准并开工', turn).isHidden())
    await overview.getByRole('button', { name: /^定位任务 / }).click()
    await button('批准并开工', turn).waitFor()
    assert.equal(page.url(), teamUrl + '/' + id)
    await page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await overview.isHidden())
    assert.ok(await page.getByRole('log', { name: '对话记录' }).evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await click('打开对话侧栏')
    await button('打开对话 回放核对', sidebar).click()
    assert.equal(await draft.inputValue(), '保留在单聊里的草稿')
    assert.deepEqual(errors, [])
})

test('desktop remembers responsive panes, shortcuts and themes without changing the chat', async t => {
    const { page, hub, click, button, tab, errors, capture } = await workbench(t)
    const link = await prepareExercise(hub)
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.goto(link)
    const root = page.locator('html')
    const separator = name => page.getByRole('separator', { name: '调整' + name + '宽度' })
    const left = separator('会话列表')
    const right = separator('协作概览')
    const width = element => element.evaluate(el => el.offsetWidth)
    const rail = page.locator('.solo-rail')
    const summary = page.locator('.task-overview')
    await right.waitFor()
    assert.equal(await root.getAttribute('data-theme'), 'dark')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.locator('html[data-theme=light]').waitFor()
    await page.keyboard.press('Control+,')
    await click('深色')
    await click('暮紫')
    await page.keyboard.press('Alt+2')
    assert.equal(page.url(), link, 'shortcuts are suspended while a dialog is open')
    await capture('appearance')
    await page.keyboard.press('Escape')

    const initial = await width(rail)
    const other = await width(summary)
    const box = await left.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + 20)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 58, box.y + 20)
    await page.mouse.up()
    assert.equal(await width(rail), initial + 58)
    await right.press('ArrowLeft')
    assert.equal(await width(summary), other + 8)
    await page.keyboard.press('Alt+[')
    await page.keyboard.press('Alt+]')
    await page.reload()
    await button('展开协作概览').waitFor()
    assert.ok(await rail.isHidden())
    assert.equal(await root.getAttribute('data-theme'), 'dark')
    assert.equal(await root.getAttribute('data-accent'), 'violet')
    await page.keyboard.press('Alt+[')
    await page.keyboard.press('Alt+]')
    await right.waitFor()
    assert.equal(await width(rail), initial + 58)
    assert.equal(await width(summary), other + 8)
    await page.setViewportSize({ width: 800, height: 760 })
    await page.waitForFunction(() => document.querySelector('.solo-rail').offsetWidth < 260)
    assert.ok(await right.isHidden())
    await page.setViewportSize({ width: 1400, height: 884 })
    await page.waitForFunction(w => document.querySelector('.solo-rail').offsetWidth === w, initial + 58)
    await left.dblclick()
    assert.equal(await width(rail), initial)
    await page.keyboard.press('Alt+3')
    await separator('项目与任务').press('ArrowRight')
    const detail = separator('组织详情')
    await detail.press('ArrowLeft')
    const inspectorWidth = await width(page.locator('.project-org-details'))
    await page.locator('.project-window-session').click()
    const split = page.getByRole('separator', { name: '调整任务与流程图宽度' })
    await split.press('ArrowRight')
    await click('宽屏阅读')
    await page.reload()
    await click('显示流程')
    assert.equal(await split.getAttribute('aria-valuenow'), '46')
    await click('项目组织')
    await detail.waitFor()
    assert.equal(await width(page.locator('.project-org-details')), inspectorWidth)
    await page.keyboard.press('Alt+4')
    assert.equal(await tab('终端').getAttribute('aria-selected'), 'true')
    const grid = page.locator('.hub-tools .grid')
    await grid.waitFor()
    assert.equal(await grid.evaluate(el => getComputedStyle(el).backgroundColor),
        await page.evaluate(() => {
            const el = document.createElement('div')
            el.style.backgroundColor = 'var(--card)'
            document.body.append(el)
            const color = getComputedStyle(el).backgroundColor
            el.remove()
            return color
        }))
    await click('外观与布局')
    await click('恢复默认布局')
    await click('关闭设置')
    await page.keyboard.press('Alt+1')
    // Reloading on a project leaves chat data unloaded until it becomes active.
    // Wait for the actual selection, not the interim /#chat route.
    await page.waitForURL(link)
    await summary.waitFor()
    assert.equal(await width(summary), other)
    assert.equal(await root.getAttribute('data-accent'), 'violet')
    assert.deepEqual(errors, [])
})

test('code and delivery readers preserve source, ignore markup and do not change quoted content', async t => {
    const { page, hub, button, click, dialog, errors, capture } = await workbench(t)
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } })
    })
    await page.goto(await prepareExercise(hub))
    const source = 'const title = "<b>literal</b>"\nconsole.log(title)'
    const text = ['## 检查结果', '- **保留**原文', '<img src="/unexpected" />', '```ts', source, '```'].join('\n')
    await page.getByLabel('消息内容').fill(text)
    await click('发送消息')
    const reply = page.locator('article:not([data-own])[data-status=done]')
    const code = reply.locator('.message-code pre')
    await code.waitFor()
    assert.equal(await code.textContent(), source)
    assert.equal(await code.locator('[data-token=keyword]').innerText(), 'const')
    assert.equal(await reply.locator('img').count(), 0)
    await button('复制代码', reply).click()
    assert.equal(await page.evaluate(() => window.copied), source)
    await button('自动换行', reply).click()
    assert.equal(await code.evaluate(el => getComputedStyle(el).whiteSpace), 'pre-wrap')
    await click('预览回复')
    await dialog.getByRole('heading', { name: '检查结果' }).waitFor()
    await capture('code-reader')
    await button('原文', dialog).click()
    const original = await dialog.locator('.reader-raw').textContent()
    assert.ok(original.endsWith(text))
    await click('复制原文')
    assert.equal(await page.evaluate(() => window.copied), original)
    await page.keyboard.press('Escape')
    await button('引用到团队', reply).click()
    assert.equal(await page.getByLabel('团队目标').inputValue(), original)
    await click('批准并开工')
    await page.locator('.team-turn[data-stage=done]').waitFor()
    await click('预览交付物')
    await button('原文', dialog).click()
    const delivered = await dialog.locator('.reader-raw').textContent()
    assert.match(delivered, /^simulated:/)
    await button('排版', dialog).click()
    assert.equal(await dialog.locator('.message-body').textContent(), delivered.slice(10))
    await click('关闭预览')
    await click('引用到单聊')
    assert.equal(await page.getByLabel('消息内容').inputValue(), delivered)
    assert.deepEqual(errors, [])
})

test('hive opens the original approval, parallel orders, join and acceptance diagram for the exact task version',
    { timeout: 45000 }, async t => {
        const { page, hub, button, click, createProjectTeam, errors, capture } = await workbench(t)
        await page.goto(hub.url + '/#team')
        await createProjectTeam()
        await click('从这里开始任务')
        await click('助理拆单')
        const goal = '并行开发战斗回放功能和撰写回放说明，然后测试战斗回放'
        await page.getByRole('textbox', { name: '任务内容' }).fill(goal)
        await click('生成开工方案')
        await button('批准并开工').waitFor()
        const team = page.locator('#panel-team')
        const hive = page.locator('#panel-hive')
        const visit = team.getByRole('link', { name: '查看协作' })
        const original = page.url()
        const taskUrl = hub.url + '/#hive/' + original.split('/').at(-1)
        // Compare logical positions and wire paths, independent of the available viewport and zoom.
        const diagram = scope => scope.locator('.auto-route').evaluate(el => ({
            gates: Array.from(el.querySelectorAll('[data-kind=human]'), node => [
                node.querySelector('.odc-node-header').textContent, node.dataset.gateStatus,
            ]),
            orders: Array.from(el.querySelectorAll('[data-folder]'), unit => [
                unit.querySelector('.odc-delivery-code').textContent, unit.querySelector('.odc-output-title').textContent,
            ]),
            positions: Array.from(el.querySelectorAll('.odc-unit'), unit => [unit.style.left, unit.style.top]),
            paths: Array.from(el.querySelectorAll(':scope > svg > path'), path => path.getAttribute('d')),
        }))
        const plan = await diagram(team)
        assert.deepEqual(plan.gates, [['开工审批', 'pending'], ['最终验收', 'waiting']])
        assert.deepEqual(plan.orders, [['D1', 'D3'], ['D2', 'D3'], ['D3', '最终验收']])
        assert.equal(plan.positions[1][0], plan.positions[2][0])
        assert.notEqual(plan.positions[1][1], plan.positions[2][1])
        assert.equal(plan.paths.length, 5)
        await visit.click()
        await page.waitForURL(taskUrl)
        assert.deepEqual(await diagram(hive), plan)
        await capture('hive-dependency')
        await hive.locator('.auto-route .odc-output').last().click()
        const detail = hive.getByRole('region', { name: '节点详情' })
        await detail.getByText('D1、D2', { exact: true }).waitFor()
        assert.equal(await hive.locator('.auto-route path[data-active]').count(), 3)
        await hive.locator('.hive-all').click()
        await hive.locator('.hive-overview').waitFor()
        await hive.locator('.hive-list nav button').filter({ hasText: goal }).click()
        await page.waitForURL(taskUrl)
        assert.deepEqual(await diagram(hive), plan)
        await button('查看任务', hive).click()
        await page.waitForURL(original)
        await click('批准并开工')
        await button('退回修改').waitFor()
        await page.getByLabel('验收反馈').fill('补充回放边界测试')
        await click('退回修改')
        await button('批准并开工').waitFor()
        const revised = await diagram(team)
        assert.equal(revised.orders.length, 4)
        const revisedUrl = hub.url + '/#hive/' + page.url().split('/').at(-1)
        assert.notEqual(revisedUrl, taskUrl)
        await visit.click()
        await page.waitForURL(revisedUrl)
        assert.deepEqual(await diagram(hive), revised)
        await button('上一版', hive).click()
        await page.waitForURL(taskUrl)
        const previous = await diagram(hive)
        assert.deepEqual(previous.paths, plan.paths)
        assert.deepEqual(previous.gates, [['开工审批', 'approved'], ['最终验收', 'cancelled']])
        await button('下一版', hive).click()
        await page.waitForURL(revisedUrl)
        assert.deepEqual(await diagram(hive), revised)
        assert.deepEqual(errors, [])
    })

test('workbench defaults to the approved role context, supports one-off opt-out and clears it without deleting tasks',
    { skip: process.platform !== 'win32', timeout: 90000 }, async context => {
        const { page, hub, button, click, errors } = await workbench(context, async options => {
            const name = '@agentclientprotocol/claude-agent-acp'
            const adapter = path.join(options.home, 'node_modules', name)
            await mkdir(adapter, { recursive:true })
            await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name, bin:'index.mjs' }))
            await copyFile(new URL('../../tests/fixtures/pooled-acp.mjs', import.meta.url), path.join(adapter, 'index.mjs'))
            const env = process.env
            try {
                process.env = { SystemRoot:env.SystemRoot, TEMP:options.home, TMP:options.home,
                    MARIANA_NODE:process.execPath, MARIANA_ACP_ROOT:options.home }
                return await startHub({ ...options, executable:env.MARIANA_HUB_HOST })
            } finally { process.env = env }
        })
        const token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1]
        async function api(op, fields = {}) {
            const response = await fetch(hub.url + '/api', { method:'POST', body:JSON.stringify({op,...fields}),
                headers:{origin:hub.url, 'x-hub-token':token, 'content-type':'application/json'} })
            const result = await response.json()
            assert.ok(result.ok, result.error)
            return result.data
        }
        const {chatId:conversationId} = await api('chat.create', { name:'主会话', engine:'offline' })
        const {projectId,groupId} = await api('project.create', { name:'复用试点', assistant:{name:'调度台'} })
        await api('project.add', { projectId, groupId, name:'货款岗', engine:'claude-code', skills:['货款岗'] })
        await api('project.organization', { projectId, enabled:true })
        const confirmations = []
        page.on('dialog', dialog => {
            confirmations.push(dialog.message())
            return dialog.accept()
        })
        for (const text of ['只需货款岗首稿','只需货款岗调整','只需货款岗单次','只需货款岗重新开始']) {
            const {taskId} = await api('project.auto', {projectId,groupId,conversationId,text,requestId:crypto.randomUUID()})
            await page.goto(hub.url + '/#team/' + projectId + '/' + groupId + '/' + taskId)
            await page.reload()
            const opt = page.getByRole('checkbox', {name:'启用本次岗位会话复用'})
            await opt.waitFor()
            assert.equal(await opt.isChecked(), true)
            if (text.endsWith('调整')) {
                await page.getByText(/1 次已验收/).click()
                await page.getByText('交付 只需货款岗首稿', {exact:true}).waitFor()
            }
            const isolated = text.endsWith('单次')
            if (isolated) await opt.uncheck()
            const approval = page.waitForRequest(request => request.url().endsWith('/api') &&
                request.method() === 'POST' && request.postDataJSON().op === 'project.approve')
            await click('批准并开工')
            const fields = (await approval).postDataJSON()
            assert.equal(fields.confirm, true)
            assert.equal(!!fields.roleSessionPin, !isolated)
            assert.match(confirmations.at(-1), isolated ? /本次独立执行/ : /本次启用岗位会话复用/)
            await click('通过并继续')
            await click('验收通过')
            await page.getByText('已验收的交付', {exact:true}).waitFor()
        }
        const clear = button('清理本会话岗位记忆')
        await clear.click()
        await clear.waitFor({state:'hidden'})
        const tasks = (await api('project.list')).projects[0].tasks
        assert.deepEqual(tasks.map(task=>task.steps[0].roleRun?.mode), ['fresh',undefined,'continue','fresh'])
        assert.ok(tasks.every(task=>!task.hasRoleMemory && task.stage==='done'))
        assert.deepEqual(errors,[])
    })

test('two browser tabs approving the same verified human gate cause only one downstream execution',
    { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
        const { page, hub, dataDir, button } = await workbench(t, async options => {
            for (const name of ['@agentclientprotocol/codex-acp', '@agentclientprotocol/claude-agent-acp']) {
                const adapter = path.join(options.home, 'node_modules', name)
                await mkdir(adapter, { recursive: true })
                await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }))
                await copyFile(new URL('../../tests/fixtures/verified-acp.mjs', import.meta.url), path.join(adapter, 'index.mjs'))
            }
            const env = process.env
            try {
                process.env = { SystemRoot: env.SystemRoot, TMP: options.home, TEMP: options.home,
                    MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: options.home }
                return await startHub({ ...options, executable: env.MARIANA_HUB_HOST })
            } finally { process.env = env }
        })
        const token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1]
        async function api(op, fields) {
            const res = await fetch(hub.url + '/api', { method: 'POST', body: JSON.stringify({ op, ...fields }),
                headers: { origin: hub.url, 'x-hub-token': token, 'content-type': 'application/json' } })
            const result = await res.json()
            assert.ok(result.ok, result.error)
            return result.data
        }
        const { projectId, groupId } = await api('project.create', { name: '并发验收', assistant: { name: 'planner', engine: 'codex' } })
        const { projects } = await api('project.add', { projectId, groupId, name: 'worker', engine: 'claude-code' })
        const { leadId: plannerId, plannerRevision } = projects[0].groups[0]
        const { taskId } = await api('project.auto', { projectId, groupId, plannerId, plannerRevision, confirmPlanner: true,
            requestId: crypto.randomUUID(), schemaVersion: 2, text: 'human-tabs' })
        const url = hub.url + '/#team/' + projectId + '/' + groupId + '/' + taskId
        const second = await page.context().newPage()
        const tabs = [page, second]
        for (const tab of tabs) tab.on('dialog', d => d.accept())
        await page.goto(url)
        await button('批准并开工').click()
        await button('通过并继续').waitFor()
        await second.goto(url)
        await button('通过并继续', second).waitFor()
        const responses = []
        let unlock
        const both = new Promise(resolve => { unlock = resolve })
        for (const tab of tabs) {
            await tab.route('**/api', async route => {
                if (route.request().postDataJSON().op !== 'project.node_review') return route.continue()
                const response = await route.fetch()
                responses.push(await response.json())
                if (responses.length === 2) unlock()
                await both
                await route.fulfill({ response })
            })
        }
        await Promise.all(tabs.map(tab => button('通过并继续', tab).click()))
        await both
        assert.equal(responses.filter(r => r.ok).length, 1)
        await page.getByLabel('D2 审阅意见').waitFor()
        await button('通过并继续').click()
        await button('验收通过').waitFor()
        await second.reload()
        await button('验收通过', second).waitFor()
        const records = await readFile(path.join(dataDir, '..', 'calls.ndjson'), 'utf8')
        const requests = records.trim().split(/\r?\n/).map(line => JSON.parse(line).req)
        assert.equal(requests.filter(req => req.action === 'plan').length, 1)
        assert.deepEqual(requests.filter(req => req.action !== 'plan').map(req => req.order), ['D1','D2'])
    })

test('partial rework remains approvable in the originating chat after reload', {timeout:40000}, async t=>{
  const {page,hub,dataDir,button,click,switchTo,createProjectTeam,errors,api}=await workbench(t)
  const log=page.getByRole('log',{name:'对话记录'})
  const toggle=page.getByRole('switch',{name:'团队模式'})
  const goal='并行开发战斗回放功能和撰写回放说明，然后测试战斗回放'
  await page.goto(hub.url)
  await click('新建对话')
  await toggle.waitFor()
  await toggle.click()
  await click('组织管理')
  const project=await createProjectTeam()
  await switchTo('会话')
  await page.getByRole('combobox',{name:'项目',exact:true}).selectOption({label:project})
  await page.getByRole('combobox',{name:'工作组'}).selectOption({label:'整个项目'})
  await page.getByLabel('团队目标',{exact:true}).fill(goal)
  assert.equal((await api('chat.list')).chats.length,0)
  await click('生成开工方案')
  await click('批准并开工')
  await button('验收通过').waitFor()
  const {chats}=await api('chat.list')
  assert.equal(chats.length,1)
  assert.deepEqual([chats[0].title,chats[0].titleSource,chats[0].messages],[goal,'auto',[]])
  await page.getByText('仅返工指定节点（保留已验收节点）').click()
  await page.locator('.auto-partial-targets label').filter({hasText:'D3'}).locator('input').check()
  await page.getByLabel('局部返工意见').fill('补充边界断言')
  await click('发起局部返工')
  await log.locator('[data-stage="rejected"]').waitFor()
  const [child,parent]=JSON.parse(await readFile(path.join(dataDir,'projects.json'),'utf8')).projects[0].tasks
  assert.equal(parent.conversationId,chats[0].id)
  assert.equal(child.parentId,parent.id)
  assert.equal(child.conversationId,parent.conversationId)
  assert.equal(child.stage,'pending')
  for(const reload of [false,true]){
    if(reload) await page.reload()
    await log.locator('[data-task-id="'+child.id+'"]').waitFor()
    await button('批准并开工').waitFor()
    assert.equal(await log.locator('[data-task-id]').count(),2)
  }
  await click('批准并开工')
  await button('验收通过').waitFor()
  assert.deepEqual(errors,[])
})

test('project workflow can be saved, matched and approved in another conversation', { timeout: 50000 }, async t => {
    const { page, dataDir, hub, click, switchTo, createProjectTeam, errors } = await workbench(t)
    const team = page.getByRole('switch', { name: '团队模式' })
    const target = page.getByLabel('团队目标', { exact: true })
    const chat = async () => {
        await click('新建对话')
        await team.waitFor()
        if (!await team.isChecked()) await team.click()
    }
    await page.goto(hub.url)
    await chat()
    await click('组织管理')
    const project = await createProjectTeam()
    const changed = page.waitForResponse(response => response.url().endsWith('/api') &&
        response.request().postDataJSON().op === 'project.organization')
    await page.getByRole('checkbox', { name: /智能派工试点/ }).click()
    assert.equal((await changed).status(), 200)
    await switchTo('会话')
    await page.getByRole('combobox', { name: '项目', exact: true }).selectOption({label:project})
    await target.fill('只需开发战斗回放功能')
    await click('生成开工方案')
    await click('批准并开工')
    await click('通过并继续')
    await click('验收通过')
    await click('存为工作流')
    await page.getByLabel('工作流名称').fill('回放开发')
    await page.getByLabel('匹配词').fill('战斗回放、录像')
    await page.getByLabel('D1 模块名称').fill('回放模块')
    await page.getByLabel('D1 岗位经验（可选）').fill('先核对帧号')
    await click('保存工作流')
    await page.getByText('已存为工作流 · 回放开发 v1').waitFor()
    await chat()
    await target.fill('增加录像导出')
    await click('匹配工作流 · 回放开发 v1')
    await page.getByRole('checkbox', { name: /仅向各自岗位附带/ }).check()
    await click('生成待批方案')
    await page.getByText('先核对帧号', {exact:true}).waitFor()
    await page.reload()
    await click('批准并开工')
    await click('通过并继续')
    await click('验收通过')
    await page.getByText('已验收的交付', {exact:true}).waitFor()
    const [second, first] = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')).projects[0].tasks
    assert.notEqual(second.conversationId, first.conversationId)
    assert.equal(second.workflow.mode, 'reuse')
    assert.equal(second.observations.some(row => row.phase === 'planning'), false)
    assert.deepEqual(errors, [])
})

test('project pilot switch persists and clarification creates an approvable child', { timeout: 40000 }, async t => {
    const { page, hub, dataDir, errors, click, button, createProjectTeam } = await workbench(t)
    await page.goto(hub.url + '/#team')
    await createProjectTeam()
    const pilot = page.getByRole('checkbox', { name: /智能派工试点/ })
    const changed = page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().op === 'project.organization')
    await pilot.click()
    assert.equal((await changed).status(), 200)
    await page.reload()
    await pilot.waitFor()
    assert.equal(await pilot.isChecked(), true)
    await click('从这里开始任务')
    await click('助理拆单')
    await page.getByRole('textbox', { name: '任务内容' }).fill('帮我处理一下')
    await click('生成开工方案')
    await page.getByLabel('补充说明', { exact: true }).fill('开发战斗回放功能')
    await click('提交澄清并重新拟单')
    await button('批准并开工').waitFor()
    const [child, parent] = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')).projects[0].tasks
    assert.equal(child.schemaVersion, 2)
    assert.equal(child.parentId, parent.id)
    assert.equal(parent.stage, 'withdrawn')
    await click('批准并开工')
    for (const step of child.steps) {
        await page.getByLabel(step.id + ' 审阅意见').waitFor()
        await page.getByText('请核对验收条件：' + step.acceptance, { exact: true }).waitFor()
        await button('通过并继续').click()
    }
    await button('验收通过').waitFor()
    assert.deepEqual(errors, [])
})

test('hive overview distinguishes unrelated projects and links to the exact standalone order', async t => {
    const { page, hub, errors, click, capture } = await workbench(t)
    await page.goto(hub.url + '/#hive')
    await page.locator('.hive-empty').getByRole('button', { name: '组织管理' }).waitFor()
    await prepareExercise(hub)
    const { taskId, projectId } = await page.evaluate(async () => {
        async function api(op, fields) {
            const response = await fetch('/api', { method: 'POST', headers: {
                'Content-Type': 'application/json', 'X-Hub-Token': document.querySelector('meta[name=hub-token]').content,
            }, body: JSON.stringify({ op, ...fields }) })
            const reply = await response.json()
            if (!reply.ok) throw new Error(reply.error)
            return reply.data
        }
        const { projectId, groupId } = await api('project.create', { name: '战斗回放', assistant: { name: '回放助理' } })
        const scope = { projectId, groupId }
        const { memberId } = await api('project.add', { ...scope, name: '开发工程师', engine: 'offline' })
        return api('project.propose', { ...scope, memberIds: [memberId], goals: ['对齐关键帧'], text: '检查倍速回放' })
    })
    await page.goto(hub.url + '/#hive/all')
    await page.reload()
    const cards = page.locator('.hive-queue button')
    await cards.nth(1).waitFor()
    assert.equal(await page.locator('.hive-agent').count(), 0, 'pending seats have not participated')
    await capture('hive-overview')
    await page.getByLabel('筛选项目').selectOption({ label: '战斗回放' })
    assert.equal(await cards.count(), 1)
    await cards.first().click()
    assert.equal(page.url(), hub.url + '/#hive/' + taskId)
    await page.locator('#panel-hive .task-route').waitFor()
    assert.equal(await page.locator('#panel-hive .odc-unit').count(), 2)
    assert.match(await page.locator('#panel-hive .odc-unit').first().innerText(), /开工审批/)
    await click('查看任务')
    assert.ok(page.url().startsWith(hub.url + '/#team/' + projectId + '/'))
    assert.ok(page.url().endsWith('/' + taskId))
    await page.getByRole('link', { name: '查看协作' }).click()
    await page.locator('#panel-hive .task-route').waitFor()
    await click('全局协作')
    await page.getByLabel('筛选项目').selectOption({ label: '全部项目' })
    assert.equal(await cards.count(), 2)
    await page.setViewportSize({ width: 320, height: 740 })
    assert.ok(await page.locator('.hive-view').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    assert.deepEqual(errors, [])
})

test('hive merges shared agents across live projects and filters activity without treating a handoff as a message',
    { timeout: 45000 }, async t => {
        const { page, hub, button, capture, errors } = await workbench(t, async options => {
            const previous = process.env.MARIANA_OFFLINE_WORK_MS
            try {
                process.env.MARIANA_OFFLINE_WORK_MS = '950'
                return await startHub(options)
            } finally {
                if (previous === undefined) delete process.env.MARIANA_OFFLINE_WORK_MS
                else process.env.MARIANA_OFFLINE_WORK_MS = previous
            }
        })
        const token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1]
        async function api(op, fields) {
            const res = await fetch(hub.url + '/api', { method: 'POST', body: JSON.stringify({ op, ...fields }),
                headers: { origin: hub.url, 'x-hub-token': token, 'content-type': 'application/json' } })
            const result = await res.json()
            assert.ok(result.ok, result.error)
            return result.data
        }
        const { agentId: editor } = await api('agent.create', { name: '共享编辑', engine: 'offline' })
        async function create(name, lead) {
            const { agentId } = await api('agent.create', { name: lead, engine: 'offline', subteam: [editor] })
            const { projectId, groupId } = await api('project.create', { name, assistant: { name: '项目助理' } })
            const scope = { projectId, groupId }
            const { memberId } = await api('project.add', { ...scope, agentId })
            const { projects, taskId } = await api('project.propose', { ...scope, text: name + '校订', memberIds: [memberId] })
            const task = projects.find(p => p.id === projectId).tasks.find(t => t.id === taskId)
            return { projectId, taskId, revision: task.revision }
        }
        const a = await create('发行组', '发行统筹')
        const b = await create('美术组', '美术统筹')
        await api('project.approve', a)
        await api('project.approve', b)
        const writes = []
        page.on('request', req => {
            if (!req.url().endsWith('/api')) return
            const { op } = req.postDataJSON()
            if (op.startsWith('project.') && op !== 'project.list') writes.push(op)
        })
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.goto(hub.url + '/#hive')
        const hive = page.locator('#panel-hive')
        const agents = hive.locator('.hive-agent')
        const editorNode = agents.filter({ hasText: '共享编辑' })
        await hive.locator('.hive-connections > g').nth(1).waitFor()
        assert.equal(await agents.count(), 3)
        assert.equal(await editorNode.count(), 1)
        assert.match(await editorNode.innerText(), /2 个项目/)
        await editorNode.click()
        const roles = hive.locator('.hive-profile > button')
        await roles.nth(1).waitFor()
        await capture('hive-shared')
        await roles.filter({ hasText: '发行组' }).click()
        await page.waitForURL(hub.url + '/#hive/' + a.taskId)
        await hive.locator('.task-route').waitFor()
        assert.match(await hive.locator('.task-route').innerText(), /发行统筹/)
        assert.equal(await hive.locator('.hive-inspector strong').innerText(), '共享编辑')
        await page.goBack()
        await editorNode.waitFor()
        assert.equal(await editorNode.getAttribute('aria-pressed'), 'true')
        await hive.getByLabel('筛选项目').selectOption({ label: '美术组' })
        await hive.locator('.hive-connections > g[data-exchange=reported]').waitFor()
        assert.equal(await agents.count(), 2)
        for (const panel of ['.hive-list nav', '.hive-overview', '.hive-stream']) {
            assert.doesNotMatch(await hive.locator(panel).innerText(), /发行组|发行统筹/)
        }
        await button('只看互动', hive).click()
        const items = hive.locator('.hive-stream li')
        assert.equal(await items.count(), 2)
        assert.match(await items.first().innerText(), /共享编辑 → 美术统筹/)
        assert.match(await items.last().innerText(), /美术统筹 → 共享编辑/)
        await items.first().getByRole('button').click()
        await page.waitForURL(hub.url + '/#hive/' + b.taskId)
        await button('回放协作', hive).waitFor()
        assert.equal(await hive.locator('.hive-inspector strong').innerText(), '共享编辑')
        await hive.locator('.hive-all').click()
        assert.equal(await hive.getByLabel('筛选项目').inputValue(), b.projectId)
        await hive.getByLabel('筛选项目').selectOption({ label: '全部项目' })
        await hive.locator('.hive-agent[data-state=finished]').nth(2).waitFor()
        assert.equal(await hive.locator('.hive-connections > g[data-exchange=reported]').count(), 2)
        assert.deepEqual(writes, [])
        assert.deepEqual(errors, [])
    })

test('hive follows a real returning team, replays only the selected prefix and links back without dispatching again',
    { timeout: 45000 }, async t => {
        const { page, hub, click, button, errors, capture } = await workbench(t, async options => {
            const previous = process.env.MARIANA_OFFLINE_WORK_MS
            try {
                process.env.MARIANA_OFFLINE_WORK_MS = '600'
                return await startHub(options)
            } finally {
                if (previous === undefined) delete process.env.MARIANA_OFFLINE_WORK_MS
                else process.env.MARIANA_OFFLINE_WORK_MS = previous
            }
        })
        const link = await prepareExercise(hub)
        const writes = []
        page.on('request', request => {
            if (!request.url().endsWith('/api')) return
            const { op } = request.postDataJSON()
            if (op.startsWith('project.') && op !== 'project.list') writes.push(op)
        })
        await page.goto(link)
        const turn = page.locator('.team-turn')
        await turn.waitFor()
        const id = await turn.getAttribute('data-task-id')
        await page.getByLabel('消息内容').fill('私聊草稿不应进入Agent 协作')
        const hive = page.locator('#panel-hive')
        const visit = turn.getByRole('link', { name: '查看协作' })
        await visit.click()
        await hive.locator('.task-route').waitFor()
        assert.equal(await hive.locator('.odc-unit').count(), 3)
        assert.equal(await hive.locator('.hive-map').count(), 0)
        assert.equal(page.url(), hub.url + '/#hive/' + id)
        assert.doesNotMatch(await hive.innerText(), /私聊草稿/)
        await button('返回会话', hive).click()
        await click('批准并开工')
        await page.keyboard.press('Alt+2')
        await hive.locator('.hive-agent[data-state=running]').nth(1).waitFor()
        assert.equal(await hive.locator('.hive-agent').count(), 4)
        assert.equal(await hive.locator('.hive-connections > g').count(), 3)
        assert.doesNotMatch(await hive.locator('.hive-map').innerText(), /审计员|发布经理|私聊草稿/)
        await capture('hive-parallel')
        await hive.getByRole('button', { name: /文案编辑 · / }).first().click()
        await hive.locator('.hive-profile button[data-state]').first().waitFor()
        assert.doesNotMatch(await hive.locator('.hive-events').innerText(), /设计师/)
        await button('只看互动', hive).click()
        assert.equal(await hive.locator('.hive-events li[data-kind=started]').count(), 0)
        await button('清除成员筛选', hive).click()
        await hive.locator('.hive-events li[data-kind=returned]').first().waitFor()
        await hive.locator('.hive-events li[data-kind=returned] button').first().click()
        await page.waitForURL(hub.url + '/#hive/' + id)
        await hive.locator('.hive-participants button[data-reworked=true]').first().waitFor()
        await button('回放协作', hive).waitFor()
        assert.equal(await hive.locator('.task-route .odc-node').count(), 3)
        assert.equal(await hive.locator('.hive-participants button').count(), 3)
        assert.equal(await hive.locator('.hive-events li').count(), 23)
        const returned = hive.locator('.hive-events li[data-kind=returned]').first()
        await returned.locator('button').click()
        assert.match(await hive.locator('.hive-inspector').innerText(), /退回意见/)
        await click('回放协作')
        const slider = hive.getByRole('slider', { name: '协作回放进度' })
        await slider.fill('6')
        await button('继续回放', hive).waitFor()
        assert.equal(await hive.locator('.hive-events li').count(), 6)
        assert.equal(await hive.locator('.hive-participants button[data-reworked=true]').count(), 0)
        assert.equal(await hive.locator('.hive-participants button[data-state=running]').count(), 2)
        await hive.locator('.odc-output').first().click()
        const details = hive.locator('.odc-delivery-detail')
        await details.waitFor()
        assert.match(await details.innerText(), /2 人并行执行/)
        assert.doesNotMatch(await details.locator('.subteam-run').innerText(), /退回意见|重新派工|重做|已模拟完成|审核通过/)
        await button('关闭节点详情', hive).click()
        assert.equal(await returned.count(), 0)
        await slider.fill('1')
        assert.equal(await hive.locator('.hive-events li').count(), 1)
        await click('退出回放')
        await page.getByRole('separator', { name: '调整协作任务宽度' }).press('ArrowRight')
        await page.reload()
        await button('回放协作', hive).waitFor()
        assert.equal(await hive.locator('.hive-list').evaluate(el => el.offsetWidth), 268)
        await hive.locator('.hive-all').click()
        await hive.locator('.hive-map').waitFor()
        assert.equal(await hive.locator('.hive-agent').count(), 5)
        assert.equal(await hive.locator('.hive-connections > g').count(), 3)
        assert.doesNotMatch(await hive.locator('.hive-map').innerText(), /审计员/)
        await button('放大协作图', hive).click()
        await button('适应窗口', hive).click()
        await page.setViewportSize({ width: 390, height: 844 })
        await page.waitForFunction(() => {
            const canvas = document.querySelector('.hive-canvas')
            return canvas.scrollWidth <= canvas.clientWidth + 1 && canvas.scrollHeight <= canvas.clientHeight + 1
        })
        assert.ok(await hive.locator('.hive-view').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
        await capture('hive-mobile')
        assert.ok(await hive.locator('.hive-list').evaluate(el => el.offsetHeight >= el.scrollHeight))
        assert.ok(await hive.locator('.hive-overview').evaluate(el => el.offsetHeight + 1 >= el.scrollHeight))
        await hive.getByLabel('选择任务').selectOption(id)
        await hive.locator('.task-route').waitFor()
        assert.ok(await hive.locator('.hive-view').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
        await button('返回会话', hive).click()
        await turn.waitFor()
        assert.equal(page.url(), link + '/' + id)
        assert.equal(await page.getByLabel('消息内容').inputValue(), '')
        const feed = turn.locator('.activity-feed')
        await button('收起协作动态', feed).click()
        await feed.locator('.activity-latest').waitFor()
        await button('展开协作动态', feed).click()
        await button('回放过程', feed).click()
        await feed.getByRole('slider', { name: '回放进度' }).fill('3')
        assert.equal(await feed.locator('li').count(), 3)
        await button('退出回放', feed).click()
        assert.deepEqual(writes, ['project.approve'])
        assert.deepEqual(errors, [])
    })

test('resource tabs require an explicit legacy role and keep independent drafts through saves and refresh', async t => {
    const { hub, page, button, click, switchTo, capture, errors } = await workbench(t)
    await page.goto(hub.url + '/#skills')
    const scope = page.locator('#scope')
    const skill = page.locator('[data-skill="replay-check"]')
    await skill.waitFor()
    assert.equal(await scope.inputValue(), '')
    assert.ok(await skill.isDisabled())
    assert.ok(await button('保存绑定').isDisabled())
    await capture('empty-resources')
    await switchTo('角色记忆')
    const note = page.getByLabel('记忆内容')
    assert.ok(await note.isDisabled())
    assert.ok(await button('添加记忆').isDisabled())
    const [a, b] = await scope.locator('optgroup[label="顺序流程"] option').evaluateAll(items => items.map(o => o.value))
    await scope.selectOption(a)
    await note.fill('甲的草稿')
    await scope.selectOption(b)
    assert.equal(await note.inputValue(), '')
    await note.fill('乙的草稿')
    await switchTo('技能库')
    await page.locator('#query').fill('replay')
    await skill.check()
    await scope.selectOption(a)
    assert.equal(await skill.isChecked(), false)
    await skill.check()
    await click('保存绑定')
    await page.getByText('绑定已保存', { exact: true }).waitFor()
    await scope.selectOption(b)
    assert.ok(await skill.isChecked())
    assert.equal(await page.locator('#query').inputValue(), 'replay')
    await switchTo('角色记忆')
    assert.equal(await note.inputValue(), '乙的草稿')
    await click('添加记忆')
    await page.locator('.note pre').getByText('乙的草稿').waitFor()
    assert.equal(await note.inputValue(), '')
    await scope.selectOption(a)
    assert.equal(await note.inputValue(), '甲的草稿')
    assert.equal(await page.locator('.note').count(), 0)
    assert.deepEqual(errors, [])
})

test('switch between agent conversations, resources and approved team workflows in one document', { timeout: 120000 }, async t => {
    const { page, dataDir, hub, errors, capture, button, click, tab, switchTo, dialog, create, addMember, createProjectTeam } = await workbench(t)
    const project = '北境围城'
    const subject = '验证战斗回放的结果一致性'
    try {
        await page.goto(hub.url)
        const documents = []
        page.on('request', req => { if (req.isNavigationRequest()) documents.push(req.url()) })
        const chatName = '单人回放助手'
        const personal = page.getByLabel('消息内容')
        await click('新建对话')
        await page.locator('summary').filter({ hasText: '更多设置' }).click()
        await page.getByLabel('Agent 名称（可选）').fill(chatName)
        await page.getByLabel('岗位职责').fill('检查战斗回放数据')
        await personal.fill('检查回放一致性')
        await click('发送消息')
        await page.getByRole('log').getByText(/离线模拟 · 已收到/).waitFor()
        await click('对话配置')
        await page.getByLabel('岗位职责').fill('检查回放功能和数据')
        await click('技能与记忆')
        await dialog.getByLabel('replay-check').check()
        await button('保存绑定', dialog).click()
        await dialog.getByText('绑定已保存').waitFor()
        await capture('chat-skills')
        await button('记忆', dialog).click()
        const note = '回放按帧号核对'
        await dialog.getByLabel('记忆内容').fill(note)
        await button('添加记忆', dialog).click()
        await dialog.getByText('记忆已添加').waitFor()
        await button('关闭', dialog).click()
        assert.equal(await page.getByLabel('岗位职责').inputValue(), '检查回放功能和数据')
        await click('保存配置')
        await personal.fill('这是单人草稿')
        await capture('unified-chat')
        await switchTo('技能库')
        const scope = page.locator('#scope')
        await scope.locator('option[value^="chat/"]').waitFor({state: 'attached'})
        const personalScope = await scope.locator('option[value^="chat/"]').getAttribute('value')
        await scope.selectOption(personalScope)
        assert.ok(await page.locator('[data-skill="replay-check"]').isChecked())
        await switchTo('组织管理')
        await page.getByText('创建你的第一个项目').waitFor()
        await capture('empty')
        await button('新建项目', page.locator('main')).click()
        await dialog.getByRole('checkbox').check()
        await dialog.locator('input[name="memberName"]').fill('制作人助理')
        await create('项目', project)
        for (const [group, leader] of [['玩法组', '玩法制作人'], ['内容组', '内容制作人'], ['技术组', '技术制作人']]) {
            await addMember(leader)
            await click('新建工作组')
            await dialog.locator('select').selectOption({ label: leader + ' · 离线模拟' })
            await create('工作组', group)
            await page.getByRole('region', { name: group + '组织图' }).waitFor()
            if (group !== '技术组') await button(project, page.locator('.project-org-heading')).click()
        }
        await addMember('SLG 程序员', '编程', '负责 SLG 战斗回放')
        await addMember('回放测试员')
        await click('查看SLG 程序员')
        await capture('inspector')
        await click('技能与记忆')
        assert.equal(await dialog.getByLabel('replay-check').isChecked(), false)
        await dialog.getByLabel('replay-check').check()
        await button('保存绑定', dialog).click()
        await dialog.getByText('绑定已保存').waitFor()
        await button('记忆', dialog).click()
        await dialog.getByLabel('复制已有记忆').selectOption({ index: 1 })
        await button('复制记忆', dialog).click()
        await dialog.getByText('已复制为独立记忆').waitFor()
        await capture('member-memory')
        await button('关闭', dialog).click()
        await switchTo('角色记忆')
        const teamMember = scope.locator('optgroup[label="虚拟团队"] option').filter({ hasText: 'SLG 程序员' })
        await teamMember.waitFor({state:'attached'})
        const memberScope = await teamMember.getAttribute('value')
        await scope.selectOption(memberScope)
        await page.locator('.note pre').getByText(note).waitFor()
        const savedResources = JSON.parse(await readFile(path.join(dataDir, 'resources.json'), 'utf8'))
        assert.deepEqual(savedResources.memories.map(m => m.scope), [personalScope, memberScope])
        assert.deepEqual(savedResources.bindings[memberScope].map(s => s.id), ['replay-check'])
        assert.ok(!JSON.stringify(savedResources).includes('PRIVATE_REPLAY_SKILL'))
        await switchTo('组织管理')
        await click('单独对话')
        await page.getByText(/共用此 Agent 的配置/).waitFor()
        await page.getByText('更多设置', { exact: true }).click()
        assert.ok(await page.getByLabel('复用此 Agent 的配置、技能与记忆').isChecked())
        assert.equal(await page.getByLabel('Agent 名称').inputValue(), 'SLG 程序员')
        assert.equal(await page.getByLabel('岗位职责').inputValue(), '负责 SLG 战斗回放')
        await capture('member-chat')
        await click('取消')
        await page.goBack()
        await button('单独对话').waitFor()
        await page.goForward()
        assert.equal(await personal.inputValue(), '这是单人草稿')
        await tab('会话').press('ArrowRight')
        await tab('Agent 协作').press('ArrowRight')
        await button('单独对话').waitFor()
        await click('从这里开始任务')
        const textarea = page.getByRole('textbox', { name: '任务内容' })
        await page.getByRole('heading', { name: '新任务', exact: true }).waitFor()
        await textarea.fill(subject)
        await switchTo('会话')
        assert.equal(await personal.inputValue(), '这是单人草稿')
        await switchTo('组织管理')
        assert.equal(await textarea.inputValue(), subject)
        assert.deepEqual(documents, [])
        await capture('draft')
        await page.locator('.task-seat-picker summary').click()
        assert.equal(await page.locator('.task-seat-picker li').count(), 3)
        await page.locator('.task-seat-picker input').first().uncheck()
        await page.getByLabel('回放测试员本次分工').fill('独立核对重放结果')
        await page.getByLabel('SLG 程序员本次分工').fill('分析回放差异与修复方案')
        await click('上移回放测试员')
        await click('提交开工方案')
        await button('批准并开工').waitFor()
        await capture('plan')
        await page.locator('.odc-node').filter({ hasText: '独立核对重放结果' }).click()
        await page.getByRole('region', { name: '节点详情' }).getByText('独立核对重放结果', { exact: true }).waitFor()
        await click('关闭节点详情')
        await click('项目组织')
        await button(project, page.locator('.project-org-heading')).click()
        const groupTask = page.locator('.project-seat-work .project-seat-run button').filter({ hasText: subject })
        await groupTask.locator('[data-stage=pending]').waitFor()
        assert.match(await groupTask.innerText(), /技术组/)
        await capture('organization')
        await page.setViewportSize({ width: 320, height: 830 })
        const heading = page.locator('.project-org-heading')
        assert.ok(await heading.locator('button:visible').evaluateAll(buttons => buttons.every(button => {
            const { left, right } = button.getBoundingClientRect()
            return left >= 0 && right <= window.innerWidth
        })))
        await page.locator('.project-window-attention-toggle').click()
        await dialog.locator('.project-window-inbox-item').click()
        await page.setViewportSize({ width: 1400, height: 884 })
        await click('批准并开工')
        await page.getByText('离线模拟结果', { exact: true }).waitFor()
        await capture('result')
        const old = new URL(page.url()).hash.replace('#team/', '#')
        await page.goto(hub.url + '/workbench/' + old)
        await page.getByText('离线模拟结果', { exact: true }).waitFor()
        assert.equal(new URL(page.url()).pathname, '/')
        await page.reload()
        await page.getByText('离线模拟结果', { exact: true }).waitFor()
        const state = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8'))
        const saved = state.projects[0]
        const task = saved.tasks[0]
        assert.equal(saved.groups.length, 4)
        assert.equal(task.leadName, '技术制作人')
        assert.equal(task.stage, 'done')
        assert.equal(task.result, 'simulated:' + subject)
        assert.deepEqual(task.steps.map(s => s.name), ['回放测试员', 'SLG 程序员'])
        assert.deepEqual(task.steps.map(s => s.goal), ['独立核对重放结果', '分析回放差异与修复方案'])
        assert.deepEqual(task.history.map(entry => entry.target), task.steps.map(step => step.memberId))
        await page.setViewportSize({ width: 390, height: 844 })
        await capture('mobile-task')
        await click('项目组织')
        await page.getByRole('region', { name: '技术组组织图' }).waitFor()
        assert.equal(await page.evaluate(() => document.body.scrollWidth), 390)
        await capture('mobile-organization')
        await click('打开项目侧栏')
        await click('收起侧栏')
        await switchTo('会话')
        await personal.waitFor()
        await capture('mobile-agent')
        await switchTo('组织管理')
        await click('打开项目侧栏')
        await page.getByRole('link', { name: '顺序流程' }).click()
        await page.locator('#team').waitFor()
        await capture('mobile-tools')
        await page.setViewportSize({ width: 1440, height: 900 })
        await page.locator('#dispatch textarea').fill('顺序流程草稿')
        await switchTo('角色记忆')
        await page.getByLabel('记忆内容').fill('优先检查输入边界')
        await switchTo('终端')
        await capture('unified-terminals')
        await page.locator('[data-filter="codex"]').click()
        await page.locator('#filter').waitFor()
        assert.equal(await page.locator('#filter').inputValue(), 'codex')
        assert.equal(await tab('技能库').getAttribute('aria-selected'), 'true')
        await switchTo('角色记忆')
        assert.equal(await page.getByLabel('记忆内容').inputValue(), '优先检查输入边界')
        await switchTo('组织管理')
        await page.getByRole('link', { name: '顺序流程' }).click()
        assert.equal(await page.locator('#dispatch textarea').inputValue(), '顺序流程草稿')
        await click('启动并发布')
        await page.locator('#history').getByText('已完成', {exact: true}).waitFor()
        await capture('unified-flow')
        page.once('dialog', modal => modal.accept())
        await click('停止团队')
        await button('启动团队').waitFor()
        await switchTo('终端')
        await page.locator('[data-engine="claude-code"]').click()
        await page.locator('select[aria-label="执行引擎"]').waitFor()
        assert.equal(await page.getByLabel('执行引擎').inputValue(), 'claude-code')
        await click('取消')
        await click('对话配置')
        assert.equal(await page.getByLabel('岗位职责').inputValue(), '检查回放功能和数据')
        await click('取消')
        await switchTo('组织管理')
        await page.getByRole('region', { name: '技术组组织图' }).waitFor()
        await createProjectTeam()
        await click('从这里开始任务')
        await click('助理拆单')
        await textarea.fill('并行开发战斗回放功能和撰写回放说明，然后测试战斗回放')
        await click('生成开工方案')
        await button('批准并开工').waitFor()
        const proposal = page.getByRole('region', { name: '开工方案' })
        assert.equal(await proposal.locator('details').count(), 3)
        await proposal.locator('summary').last().click()
        await proposal.getByText('D1、D2', { exact: true }).waitFor()
        await capture('automatic-plan')
        await click('批准并开工')
        await button('退回修改').waitFor()
        await capture('automatic-review')
        await page.getByLabel('验收反馈').fill('补充回放边界测试')
        await click('退回修改')
        await button('批准并开工').waitFor()
        assert.equal(await proposal.locator('details').count(), 4)
        await click('上一版')
        await button('下一版').waitFor()
        await click('下一版')
        await click('提出修改')
        await page.getByLabel('修改意见').fill('D4 改派给开发工程师')
        await click('重新拟单')
        await proposal.locator('summary').last().getByText('开发工程师', { exact: false }).waitFor()
        assert.equal(await proposal.locator('details').count(), 4)
        await click('批准并开工')
        await page.getByLabel('验收反馈').fill('全部符合要求')
        await click('验收通过')
        await page.getByText('已验收的交付', { exact: true }).waitFor()
        await page.reload()
        await page.getByText('已验收的交付', { exact: true }).waitFor()
        await capture('automatic-done')
        const [latest, draft, prior] = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')).projects[0].tasks
        assert.equal(latest.stage, 'done')
        assert.equal(prior.stage, 'rejected')
        assert.equal(draft.stage, 'withdrawn')
        assert.equal(draft.parentId, prior.id)
        assert.equal(latest.parentId, draft.id)
        assert.equal(latest.steps[3].name, '开发工程师')
        assert.deepEqual(latest.steps[3].after, ['D3'])
        assert.equal(latest.reviewNote, '全部符合要求')
        assert.equal(latest.events.at(-1).type, 'accepted')
        assert.deepEqual(errors, [])
    } catch (error) {
        await capture('failure')
        t.diagnostic((await page.locator('body').innerText()).slice(0, 650))
        t.diagnostic(errors.join('\n'))
        throw error
    }
})

test('discuss, delegate, approve, rework and quote a delivery in the original conversation', { timeout: 90000 }, async t => {
    const { page, dataDir, hub, errors, capture, button, click, switchTo, createProjectTeam, dialog, create } = await workbench(t)
    const toggle = page.getByRole('switch', { name: '团队模式' })
    const log = page.getByRole('log', { name: '对话记录' })
    const personal = page.getByLabel('消息内容', { exact: true })
    const target = page.getByLabel('团队目标', { exact: true })
    const send = async text => {
        await personal.fill(text)
        await click('发送消息')
        await log.locator('article[data-own]').filter({ hasText: text })
            .locator('+ article[data-status="done"]').waitFor()
    }
    const tasks = log.locator('[data-task-id]')
    const pending = log.locator('[data-stage="pending"]')
    const review = log.locator('[data-stage="review"]')
    const projectFile = async () => JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')).projects[0]
    const goal = '并行开发战斗回放功能和撰写回放说明，然后测试战斗回放'
    try {
        await page.goto(hub.url)
        await click('新建对话')
        await toggle.waitFor()
        assert.equal(await toggle.isChecked(), false)
        await send('仅自己可见的备忘')
        const chatUrl = page.url()
        assert.match(chatUrl, /#chat\/[0-9a-f-]{36}$/)
        const conversationId = chatUrl.split('#chat/')[1]
        await send(goal)
        await personal.fill('先留在单聊里的草稿')
        await button('引用到团队', log.locator('article[data-own]').last()).click()
        assert.equal(await toggle.isChecked(), true)
        assert.equal(await target.inputValue(), goal)
        assert.ok(await button('生成开工方案').isDisabled())
        await click('组织管理')
        const project = await createProjectTeam()
        await switchTo('会话')
        assert.equal(page.url(), chatUrl)
        assert.equal(await target.inputValue(), goal)
        await page.getByRole('combobox', { name: '项目', exact: true }).selectOption({ label: project })
        const group = page.getByRole('combobox', { name: '工作组' })
        await group.selectOption({ label: '技术组' })
        await toggle.click()
        assert.equal(await personal.inputValue(), '先留在单聊里的草稿')
        await toggle.click()
        assert.equal(await group.locator('option:checked').textContent(), '技术组')
        await group.selectOption({ label: '整个项目' })
        await capture('thread-discussion')
        await click('生成开工方案')
        await pending.waitFor()
        assert.equal(await target.inputValue(), '')
        const first = (await projectFile()).tasks[0]
        assert.equal(first.conversationId, conversationId)
        assert.equal(first.text, goal)
        assert.deepEqual(first.steps.map(s => s.after), [[], [], ['D1', 'D2']])
        assert.ok(first.steps.every(step => step.status === 'pending'))
        assert.equal(await pending.getByRole('region', { name: '开工方案' }).locator('details').count(), 3)
        await capture('thread-plan')
        await click('查看流程')
        await page.getByRole('dialog', { name: '任务流程' }).waitFor()
        await capture('thread-flow')
        await click('关闭流程')
        await toggle.click()
        await click('收起任务')
        await send('审批前的私下确认')
        await click('待处理 1')
        assert.equal(page.url(), chatUrl + '/' + first.id)
        await pending.waitFor()
        await click('批准并开工')
        await review.waitFor()
        await review.getByLabel('验收反馈').fill('补充回放边界测试')
        await click('退回修改')
        await pending.waitFor()
        assert.equal(await tasks.count(), 2)
        assert.equal(page.url(), chatUrl)
        assert.equal((await projectFile()).tasks[0].steps.length, 4)
        const overview = page.getByRole('complementary', { name: '协作概览' })
        assert.equal(await overview.getByRole('button', { name: /^定位任务 / }).count(), 2)
        assert.equal(await overview.getByRole('progressbar').getAttribute('max'), '4')
        await click('批准并开工')
        await review.waitFor()
        assert.equal(await overview.getByRole('progressbar').getAttribute('value'), '4')
        await capture('thread-review')
        await page.setViewportSize({ width: 390, height: 844 })
        await toggle.click()
        await target.fill('下一项工作')
        await capture('thread-mobile')
        assert.ok(await log.evaluate(el => el.scrollWidth <= el.clientWidth))
        await review.getByLabel('验收反馈').fill('交付符合要求')
        await click('验收通过')
        const done = log.locator('[data-stage="done"]')
        await done.waitFor()
        const { tasks: [accepted, rejected] } = await projectFile()
        assert.equal(accepted.conversationId, conversationId)
        assert.equal(accepted.parentId, rejected.id)
        assert.equal(rejected.stage, 'rejected')
        assert.equal(accepted.reviewNote, '交付符合要求')
        assert.equal(accepted.events.at(-1).type, 'accepted')
        assert.doesNotMatch(JSON.stringify(await projectFile()), /仅自己可见|私下确认|单聊里的草稿/)
        await button('引用到单聊', done).click()
        assert.equal(await personal.inputValue(), accepted.result)
        assert.equal(await toggle.isChecked(), false)
        await toggle.click()
        assert.equal(await target.inputValue(), '下一项工作')
        await toggle.click()
        await send(accepted.result + '\n请总结本次交付')
        await page.setViewportSize({ width: 1400, height: 884 })
        await page.reload()
        await done.waitFor()
        await log.locator('article[data-own]').last().getByText(/请总结本次交付/).waitFor()
        assert.equal(await tasks.count(), 2)
        assert.equal(await toggle.isChecked(), false)
        await capture('thread-done')
        await click('新建对话')
        await personal.waitFor()
        assert.equal(await tasks.count(), 0)
        assert.equal(await log.locator('article').count(), 0)
        await send('其他讨论')
        await switchTo('组织管理')
        await page.locator('.project-window-session').first().click()
        await click('返回会话')
        await done.waitFor()
        assert.equal(page.url(), chatUrl + '/' + accepted.id)
        await click('对话配置')
        await switchTo('组织管理')
        await click('返回会话')
        await done.waitFor()

        // A quoted draft is bound to the displayed project, even when another
        // project is created before the user comes back to press Send.
        await button('引用到团队', log.locator('article[data-own]').first()).click()
        const projectSelect = page.getByRole('combobox', { name: '项目', exact: true })
        const projectId = await projectSelect.inputValue()
        assert.equal(projectId, (await projectFile()).id)
        await switchTo('组织管理')
        await click('新建项目')
        await dialog.getByRole('checkbox').check()
        await create('项目', '另一支团队')
        await switchTo('会话')
        assert.equal(await projectSelect.inputValue(), projectId)
        assert.equal(await target.inputValue(), '仅自己可见的备忘')

        // On removal, the old address must not silently open another chat.
        await click('对话配置')
        page.once('dialog', modal => modal.accept())
        await click('删除对话')
        await page.getByRole('heading', { name: '其他讨论' }).first().waitFor()
        await page.goto(chatUrl)
        await page.getByText('此会话已删除或不存在').waitFor()
        assert.equal(await toggle.count(), 0)
        const saved = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8'))
        const detached = saved.projects.find(p => p.id === projectId).tasks
        assert.deepEqual(detached.map(task => task.stage), ['done', 'rejected'])
        assert.ok(detached.every(task => !task.conversationId))
        assert.deepEqual(errors, [])
    } catch (error) {
        await capture('thread-failure')
        t.diagnostic((await page.locator('body').innerText()).slice(-1200))
        t.diagnostic(errors.join('\n'))
        throw error
    }
})

test('reuse an Agent across conversations and project roles without copying private history', { timeout: 90000 }, async t => {
    const { page, hub, dataDir, errors, button, click, capture, switchTo, dialog, create } = await workbench(t)
    const library = page.getByRole('dialog', { name: 'Agent 库' })
    const editor = page.getByRole('dialog', { name: '技能与记忆' })
    const log = page.getByRole('log', { name: '对话记录' })
    const composer = page.getByLabel('消息内容', { exact: true })
    const projectButton = button('新建项目', page.getByLabel('项目与任务'))
    const read = async name => JSON.parse(await readFile(path.join(dataDir, name + '.json'), 'utf8'))
    const privateText = '这条讨论只留在原会话'
    const firstNote = '验收时按帧号核对'
    const teamNote = '保留边界条件的检查结果'
    const rule = '检查战斗回放的时序和边界'
    const addMemory = async text => {
        await editor.getByLabel('记忆内容').fill(text)
        await button('添加记忆', editor).click()
        await editor.getByText(text, { exact: true }).waitFor()
    }
    const inspectMaterials = async () => {
        await click('技能与记忆')
        assert.ok(await editor.getByLabel('replay-check').isChecked())
        await button('记忆', editor).click()
        await editor.getByText(firstNote, { exact: true }).waitFor()
    }
    const reuse = async (id, alias) => {
        await button('复用 Agent', dialog).click()
        await dialog.getByLabel('选择 Agent', { exact: true }).selectOption(id)
        await dialog.getByLabel('岗位别名').fill(alias)
    }
    const newChat = async text => {
        assert.equal(await log.locator('article').count(), 0)
        await composer.fill(text)
        await click('发送消息')
        await log.getByText(/离线模拟 · 已收到/).waitFor()
        assert.equal(await log.locator('article[data-own]').count(), 1)
        await button('打开对话 ' + text).waitFor()
        return new URL(page.url()).hash.split('/')[1]
    }
    try {
        await page.goto(hub.url)
        await page.getByText('更多设置', { exact: true }).click()
        await page.getByLabel('Agent 名称（可选）').fill('战斗日志助手')
        await page.getByLabel('岗位职责').fill('核对战斗日志')
        const original = await newChat('战斗讨论')
        const agentId = 'chat/' + original + '/agent'
        await composer.fill(privateText)
        await click('发送消息')
        await log.getByText(/离线模拟 · 已收到/).nth(1).waitFor()
        await click('对话配置')
        await click('技能与记忆')
        await editor.getByLabel('replay-check').check()
        await button('保存绑定', editor).click()
        await editor.getByText('绑定已保存').waitFor()
        await button('记忆', editor).click()
        await addMemory(firstNote)
        await button('关闭', editor).click()
        await click('取消')

        await click('Agent 库')
        await button('选择 Agent 战斗日志助手', library).click()
        await library.getByLabel('Agent 名称').fill('回放专家')
        await library.getByLabel('Agent 职责').fill(rule)
        await library.getByLabel('岗位能力').fill('回放、验收')
        await button('保存档案', library).click()
        await button('选择 Agent 回放专家', library).waitFor()
        await capture('agent-library')
        await button('发起单聊', library).click()
        const sibling = await newChat('第二次讨论')
        assert.notEqual(sibling, original)

        await switchTo('组织管理')
        await projectButton.click()
        await dialog.getByRole('checkbox').check()
        await reuse(agentId, '回放助理')
        await capture('agent-reuse')
        await create('项目', '回放系统')
        await click('查看回放助理')
        await page.locator('.project-org-instructions').filter({ hasText: rule }).waitFor()
        const abilities = page.locator('.seat-skills input')
        assert.equal(await abilities.inputValue(), '回放、验收')
        await inspectMaterials()
        await addMemory(teamNote)
        await button('关闭', editor).click()
        await abilities.fill('回放、验收、自动化')
        const saved = page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().op === 'project.skills')
        await click('保存能力')
        const result = await (await saved).json()
        assert.ok(result.ok, result.error)

        await projectButton.click()
        await create('项目', '版本发布')
        await click('添加岗位')
        await reuse(agentId, '交付检查员')
        await button('添加岗位', dialog).click()
        await dialog.waitFor({ state: 'hidden' })
        await click('查看交付检查员')
        await page.locator('.project-org-instructions').filter({ hasText: rule }).waitFor()
        assert.equal(await abilities.inputValue(), '回放、验收、自动化')
        await inspectMaterials()
        await editor.getByText(teamNote, { exact: true }).waitFor()
        await capture('agent-shared-memory')
        await button('关闭', editor).click()
        await click('单独对话')
        const fromSeat = await newChat('发布讨论')
        assert.equal(new Set([original, sibling, fromSeat]).size, 3)
        await page.reload()
        await composer.waitFor()
        assert.equal(await log.locator('article[data-own]').count(), 1)
        assert.equal(await log.getByText(privateText).count(), 0)
        await click('打开对话 战斗讨论')
        await log.locator('article[data-own]').getByText(privateText, { exact: true }).waitFor()
        await click('Agent 库')
        await button('选择 Agent 回放专家', library).click()
        await button('回放系统 / 回放助理', library).waitFor()
        await button('版本发布 / 交付检查员', library).waitFor()
        assert.equal(await library.getByLabel('岗位能力').inputValue(), '回放、验收、自动化')
        await capture('agent-directory')
        await inspectMaterials()
        await editor.getByText(teamNote, { exact: true }).waitFor()
        await button('关闭', editor).click()
        await page.setViewportSize({ width: 390, height: 844 })
        assert.ok(await library.evaluate(el => el.scrollWidth <= el.clientWidth))
        await capture('agent-mobile')
        await button('发布讨论', library).click()
        await library.waitFor({ state: 'hidden' })
        assert.ok(page.url().endsWith(fromSeat))
        await page.setViewportSize({ width: 1400, height: 884 })

        // One identity sits in two projects. Only the explicitly selected
        // project's local member may be scheduled by the native dispatcher.
        await page.getByRole('switch', { name: '团队模式' }).click()
        await page.getByRole('combobox', { name: '项目', exact: true }).selectOption({ label: '版本发布' })
        await page.getByLabel('团队目标', { exact: true }).fill('验收回放结果')
        await click('生成开工方案')
        await log.getByRole('region', { name: '开工方案' }).getByText(/交付检查员/).first().waitFor()
        await click('批准并开工')
        await click('验收通过')
        await log.locator('[data-stage="done"]').waitFor()
        await switchTo('角色记忆')
        const shared = page.locator('#scope optgroup[label="共享 Agent"] option')
        await shared.waitFor({ state: 'attached' })
        assert.equal(await shared.count(), 1)
        assert.equal(await shared.getAttribute('value'), agentId)
        await switchTo('会话')

        const { agents } = await read('agents')
        assert.equal(agents.length, 1)
        assert.equal(agents[0].id, agentId)
        assert.equal(agents[0].instructions, rule)
        assert.deepEqual(agents[0].skills, ['回放', '验收', '自动化'])
        const { projects } = await read('projects')
        assert.deepEqual(projects.flatMap(p => p.members.map(m => m.agentId)), [agentId, agentId])
        assert.equal(projects[0].tasks[0].conversationId, fromSeat)
        assert.equal(projects[0].tasks[0].steps[0].memberId, projects[0].members[0].id)
        assert.equal(projects[1].tasks.length, 0)
        const { chats } = await read('chats')
        assert.deepEqual(chats.map(c => c.agentId), [agentId, agentId, agentId])
        assert.deepEqual(chats.filter(c => c.messages.some(m => m.text === privateText)).map(c => c.id), [original])
        assert.deepEqual(chats.map(c => c.title).sort(), ['战斗讨论', '第二次讨论', '发布讨论'].sort())
        const resources = await read('resources')
        assert.deepEqual(Object.keys(resources.bindings), [agentId])
        assert.deepEqual(resources.memories.map(note => note.scope), [agentId, agentId])
        assert.ok(!JSON.stringify({ agents, projects, resources }).includes(privateText))

        await click('Agent 库')
        await button('新建 Agent', library).click()
        await library.getByLabel('Agent 名称').fill('独立测试员')
        await button('创建 Agent', library).click()
        await button('选择 Agent 独立测试员', library).waitFor()
        page.once('dialog', modal => modal.accept())
        await button('删除档案', library).click()
        await button('选择 Agent 独立测试员', library).waitFor({ state: 'detached' })
        assert.equal((await read('agents')).agents.length, 1)
        assert.deepEqual(errors, [])
    } catch (error) {
        await capture('agent-identity-failure')
        t.diagnostic((await page.locator('body').innerText()).slice(-1200))
        t.diagnostic(errors.join('\n'))
        throw error
    }
})

test('native delegation is opt-in and a declined chat never dispatches', { timeout: 45000 }, async t => {
    // Independent host process reads the selector at startup.
    const prior = process.env.MARIANA_NATIVE_CODEX_MODEL
    process.env.MARIANA_NATIVE_CODEX_MODEL = 'test-model[low]'
    t.after(() => {
        if (prior === undefined) delete process.env.MARIANA_NATIVE_CODEX_MODEL
        else process.env.MARIANA_NATIVE_CODEX_MODEL = prior
    })
    const { page, hub, button, click, capture, errors, switchTo, dialog, create } = await workbench(t)
    const requests = []
    // Block network submission even if the confirmation regresses.
    await page.route('**/api', async route => {
        const input = route.request().postDataJSON()
        if (!['chat.start', 'chat.send', 'project.approve'].includes(input.op)) return route.continue()
        requests.push(input)
        await route.abort()
    })
    await page.goto(hub.url)
    await click('Agent 库')
    const library = page.getByRole('dialog', { name: 'Agent 库' })
    const native = library.getByLabel('原生子 Agent 协作', { exact: true })
    assert.ok(await native.isDisabled())
    await library.getByLabel('Agent 名称').fill('校验小组')
    await library.getByLabel('执行引擎').selectOption('codex')
    if (await native.isDisabled()) {
        await library.getByText(/当前宿主不支持原生协作/).waitFor()
        return
    }
    assert.equal(await native.isChecked(), false)
    await native.check()
    await button('创建 Agent', library).click()
    await button('发起单聊', library).waitFor()
    await capture('native-profile')
    await button('发起单聊', library).click()
    const input = page.getByLabel('消息内容')
    await input.fill('核对两份结果')
    let prompt
    page.once('dialog', async modal => {
        prompt = modal.message()
        await modal.dismiss()
    })
    await click('发送消息')
    assert.match(prompt, /两名原生子 Agent/)
    assert.match(prompt, /费用/)
    assert.match(prompt, /本机保留 CLI 会话记录/)
    assert.match(prompt, /Codex 使用 test-model\[low\]/)
    assert.equal(await input.inputValue(), '核对两份结果')
    await page.reload()
    await input.waitFor()
    await click('Agent 库')
    const model = library.getByLabel('模型 ID')
    if (await model.isEnabled()) {
        await model.fill('explicit-model[low]')
        const response = page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().op === 'agent.configure')
        await button('保存档案', library).click()
        const updated = await (await response).json()
        assert.ok(updated.ok, updated.error)
        await button('发起单聊', library).click()
        const explicit = []
        page.on('dialog', async modal => {
            explicit.push(modal.message())
            await modal.dismiss()
        })
        await input.fill('重核')
        await click('发送消息')
        await switchTo('组织管理')
        await button('新建项目', page.getByLabel('项目与任务')).click()
        await dialog.getByRole('checkbox').check()
        await button('复用 Agent', dialog).click()
        await dialog.getByLabel('选择 Agent', { exact: true }).selectOption(updated.data.agentId)
        await create('项目', '复核项目')
        await click('从这里开始任务')
        await page.getByRole('textbox', { name: '任务内容' }).fill('复核')
        await click('提交开工方案')
        await click('批准并开工')
        assert.equal(explicit.length, 2)
        for (const notice of explicit) {
            assert.match(notice, /Codex 使用 explicit-model\[low\]/)
            assert.doesNotMatch(notice, /test-model/)
        }
    }
    assert.deepEqual(requests, [])
    assert.deepEqual(errors, [])
})

async function subteamLibrary(t) {
    const fixtures = await workbench(t)
    const { page, hub, button, click, dialog, create, switchTo } = fixtures
    const library = page.getByRole('dialog', { name: 'Agent 库' })
    const editor = page.getByRole('dialog', { name: '技能与记忆' })
    const choose = library.getByLabel('添加直属成员')
    const model = library.getByLabel('模型 ID')
    const native = library.getByLabel('原生子 Agent 协作')
    await page.goto(hub.url)
    await click('Agent 库')
    await library.getByLabel('Agent 名称').waitFor()
    const autonomous = library.getByLabel('自主派工', { exact: true })
    const add = async (name, child, engine = 'offline', id = '', settings = {}) => {
        await button('新建 Agent', library).click()
        await library.getByLabel('Agent 名称').fill(name)
        await library.getByLabel('执行引擎').selectOption(engine)
        await library.getByLabel('Agent 职责').fill('负责' + name)
        if (id) await model.fill(id)
        if (settings.skill) await library.getByLabel('岗位能力').fill(settings.skill)
        if (child) {
            for (const member of [child].flat()) await choose.selectOption(member)
            assert.ok(await native.isDisabled())
            assert.equal(await autonomous.isChecked(), false)
            if (settings.autonomous) await autonomous.check()
        }
        const saved = page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().op === 'agent.create')
        await button('创建 Agent', library).click()
        const result = await (await saved).json()
        assert.ok(result.ok, result.error)
        await library.getByText('档案已保存').waitFor()
        return result.data.agentId
    }
    const bind = async () => {
        await button('技能与记忆', library).click()
        await editor.getByLabel('replay-check').check()
        await button('保存绑定', editor).click()
        await editor.getByText('绑定已保存').waitFor()
        await button('记忆', editor).click()
        await editor.getByLabel('记忆内容').fill('PRIVATE_CHILD_MEMORY')
        await button('添加记忆', editor).click()
        await editor.getByText('记忆已添加').waitFor()
        await button('关闭', editor).click()
    }
    const reuse = async id => {
        await switchTo('组织管理')
        await button('新建项目', page.getByLabel('项目与任务')).click()
        await dialog.getByRole('checkbox').check()
        await button('复用 Agent', dialog).click()
        await dialog.getByLabel('选择 Agent', { exact: true }).selectOption(id)
        await create('项目', '演示项目')
    }
    return { ...fixtures, library, native, choose, model, add, bind, reuse, autonomous }
}

test('shared subteams keep existing drafts, prevent cycles and verify two levels in chat and project orders',
    { timeout: 90000 }, async t => {
        const { page, dataDir, errors, button, click, capture, switchTo, library, choose, model, add, bind, reuse } = await subteamLibrary(t)
        const log = page.getByRole('log', { name: '对话记录' })
        const input = page.getByLabel('消息内容')
        const instructions = library.getByLabel('Agent 职责')
        try {
            assert.ok(await model.isDisabled())
            const leaf = await add('回放测试员')
            await bind()
            const manager = await add('测试负责人', leaf)
            const lead = await add('项目负责人', manager)
            assert.ok(await choose.locator('option[value="' + leaf + '"]').isDisabled())
            assert.equal(await library.locator('[data-depth="2"]').count(), 1)
            await capture('subteam-library')
            await instructions.fill('汇总本轮检查')
            await button('编辑子 Agent 回放测试员', library).click()
            assert.equal(await instructions.inputValue(), '负责回放测试员')
            await instructions.fill('校验回放边界')
            await button('保存档案', library).click()
            await library.getByText('档案已保存').waitFor()
            assert.equal(await button('删除档案', library).count(), 0)
            assert.ok(await choose.locator('option[value="' + lead + '"]').isDisabled())
            await button('上级 · 测试负责人', library).click()
            await button('上级 · 项目负责人', library).click()
            assert.equal(await instructions.inputValue(), '汇总本轮检查')
            assert.ok(await button('保存档案', library).isDisabled())
            await button('保留草稿并采用最新子团队', library).click()
            await button('移出 测试负责人', library).click()
            assert.equal(await library.locator('[data-depth]').count(), 0)
            await choose.selectOption(manager)
            await button('保存档案', library).click()
            await library.getByText('档案已保存').waitFor()
            await page.setViewportSize({ width: 390, height: 844 })
            assert.ok(await library.evaluate(el => el.scrollWidth <= el.clientWidth))
            await library.getByLabel('直属子团队').scrollIntoViewIfNeeded()
            await capture('subteam-mobile')
            await page.setViewportSize({ width: 1400, height: 884 })
            await button('发起单聊', library).click()
            await input.fill('检查日志')
            await click('发送消息')
            const branch = log.getByRole('group', { name: '子团队协作' })
            await branch.getByText('已模拟完成').waitFor()
            await branch.locator('[data-depth="2"]').getByText('回放测试员', { exact: true }).waitFor()
            await reuse(lead)
            await switchTo('会话')
            await page.getByRole('switch', { name: '团队模式' }).click()
            await page.getByLabel('团队目标').fill('汇总本轮检查')
            await click('生成开工方案')
            const plan = log.getByRole('region', { name: '开工方案' })
            await plan.getByText('回放测试员', { exact: true }).waitFor()
            assert.equal(await plan.getByText('已模拟完成').count(), 0)
            await click('批准并开工')
            await plan.getByText('已模拟完成').waitFor()
            await click('验收通过')
            await log.locator('[data-stage="done"]').waitFor()
            await page.reload()
            await log.locator('[data-stage="done"]').waitFor()
            assert.equal(await branch.getByText('已模拟完成').count(), 2)
            assert.doesNotMatch(await log.innerText(), /PRIVATE_/)
            const read = async name => JSON.parse(await readFile(path.join(dataDir, name + '.json'), 'utf8'))
            assert.deepEqual((await read('chats')).chats[0].messages[1].delegated, [leaf, manager])
            assert.deepEqual((await read('projects')).projects[0].tasks[0].steps[0].delegated, [leaf, manager])
            assert.deepEqual(Object.keys((await read('resources')).bindings), [leaf])
            await page.setViewportSize({ width: 1400, height: 1200 })
            await capture('subteam-run')
            assert.deepEqual(errors, [])
        } catch (error) {
            await capture('subteam-failure')
            t.diagnostic((await page.locator('body').innerText()).slice(-1200))
            throw error
        }
    })

test('model and descendant disclosures match the selected profiles before external sends and approvals',
    { timeout: 75000 }, async t => {
        const { page, errors, button, click, library, native, model, add, bind, reuse, capture, switchTo } = await subteamLibrary(t)
        const sent = []
        const prompts = []
        // No real external command may be dispatched in the browser suite.
        await page.route('**/api', async route => {
            const input = route.request().postDataJSON()
            if (!['chat.start', 'chat.send', 'project.auto', 'project.approve'].includes(input.op)) return route.continue()
            sent.push(input)
            await route.fulfill({ json: { ok: false, error: '已拦截测试请求' } })
        })
        await library.getByLabel('执行引擎').selectOption('codex')
        if (await native.isDisabled()) return
        const leaf = await add('独立复核', undefined, 'dsh', 'codemaker/deepseek-flash')
        await bind()
        const manager = await add('技术审阅', leaf, 'claude-code', 'deepseek-flash[1m]')
        const lead = await add('架构设计', manager, 'codex', 'gpt-6.1-terra[low]')
        await model.fill('--unsafe')
        assert.ok(await button('保存档案', library).isDisabled())
        await model.fill('gpt-6.1-terra[low]')
        await model.blur()
        await capture('subteam-models')
        await button('发起单聊', library).click()
        const input = page.getByLabel('消息内容')
        await input.fill('核对方案')
        page.once('dialog', async modal => { prompts.push(modal.message()); await modal.dismiss() })
        await click('发送消息')
        assert.equal(await input.inputValue(), '核对方案')
        assert.deepEqual(sent, [])
        page.on('dialog', async modal => { prompts.push(modal.message()); await modal.accept() })
        await click('发送消息')
        await page.getByText('已拦截测试请求').waitFor()
        assert.equal(sent[0].op, 'chat.start')
        assert.equal(sent[0].agentId, lead)
        assert.ok(sent[0].profileRevision)
        await reuse(lead)
        await click('从这里开始任务')
        await page.getByRole('textbox', { name: '任务内容' }).fill('核对方案')
        await click('提交开工方案')
        await click('批准并开工')
        await page.getByText('已拦截测试请求').filter({visible: true}).waitFor()
        assert.equal(sent[1].op, 'project.approve')
        assert.equal(prompts.length, 5)
        for (const prompt of [prompts[0], prompts[1], prompts[3]]) {
            assert.match(prompt, /gpt-6\.1-terra\[low\]/)
            assert.match(prompt, /deepseek-flash\[1m\]/)
            assert.match(prompt, /codemaker\/deepseek-flash/)
            assert.match(prompt, /费用/)
        }
        for (const prompt of [prompts[2], prompts[4]]) {
            assert.match(prompt, /独立复核/)
            assert.match(prompt, /1 个技能，1 条记忆/)
        }
        for (const request of sent) {
            assert.equal(request.confirmDelegation, true)
            assert.equal(request.includeContext, true)
            assert.ok(request.contextRevision)
        }
        await switchTo('会话')
        await page.getByRole('switch', { name: '团队模式' }).click()
        await page.getByLabel('团队目标').fill('核对方案')
        const planner = page.waitForRequest(r => r.url().endsWith('/api') && r.postDataJSON().op === 'project.auto')
        await click('生成开工方案')
        const request = (await planner).postDataJSON()
        assert.equal(request.plannerModel, 'gpt-6.1-terra[low]')
        assert.match(request.plannerRevision, /^[\w-]{43}$/)
        assert.match(request.requestId, /^[0-9a-f-]{36}$/)
        assert.equal(request.includeContext, false)
        assert.equal(request.confirmDelegation, undefined)
        assert.equal(prompts.length, 6)
        assert.match(prompts[5], /拟单时不调用子 Agent/)
        assert.doesNotMatch(JSON.stringify({ prompts, sent }), /PRIVATE_/)
        assert.deepEqual(errors, [])
    })

async function simulateProgress(page, chats, projects, capabilities) {
    await page.route('**/api', async route => {
        const op = route.request().postDataJSON().op
        if (!['chat.list', 'project.list'].includes(op)) return route.continue()
        const data = op === 'chat.list' ? { chats, capabilities } : { projects, capabilities }
        await route.fulfill({ json: { ok: true, data } })
    })

    // Hold both list responses at their initial values. Only actual stream
    // reads can drive the UI. Split bytes in the middle of a Chinese word.
    await page.addInitScript(() => {
        const original = window.fetch
        const streams = window.demoStreams = []
        window.fetch = async (url, init) => {
            if (url !== '/progress') return original(url, init)
            const token = document.querySelector('meta[name=hub-token]').content
            if (init.method !== 'POST' || new Headers(init.headers).get('x-hub-token') !== token ||
                JSON.parse(init.body).op !== 'progress') throw new Error('bad stream request')
            const body = new ReadableStream({
                start(controller) {
                    streams.push({ controller, signal: init.signal })
                    init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true })
                },
            })
            return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
        }
    })
    return frames => page.evaluate(items => {
        const stream = window.demoStreams.at(-1).controller
        const bytes = new TextEncoder().encode('\n' + items.map(item => JSON.stringify(item)).join('\n') + '\n')
        const split = Math.max(1, bytes.findIndex(value => value > 127) + 1)
        stream.enqueue(bytes.slice(0, split))
        stream.enqueue(bytes.slice(split))
    }, frames)
}

test('heartbeats keep progress alive, a silent stall reconnects and damaged frames do not displace valid progress',
    { timeout: 30000 }, async t => {
        const { page, hub, errors, click } = await workbench(t)
        const at = new Date().toISOString()
        const chats = ['甲组', '乙组'].map((name, i) => ({
            id: 'chat' + i, name, engine: 'codex', nativeTeam: true, messages: [
                { id: 'prompt' + i, role: 'user', text: '检查接口', status: 'done', at },
                { id: 'reply' + i, role: 'assistant', text: '', status: 'running', nativeTeam: true,
                    progressId: 'run' + i, progress: [], at },
            ],
        }))
        const send = await simulateProgress(page, chats, [], { acp: true, nativeTeam: true, progress: true })
        await page.clock.install()
        await page.goto(hub.url)
        await page.waitForFunction(() => window.demoStreams.length === 1)
        const rows = page.locator('article .native-progress .subtask-row')
        const events = [
            { seq: 1, kind: 'started', agentId: '', at },
            { seq: 2, kind: 'assigned', agentId: 'native/001122334455', at, after: [] },
            { seq: 3, kind: 'started', agentId: 'native/001122334455', at },
        ]
        const frame = progress => ({ progressId: 'run0', progress })
        await page.evaluate(() => window.demoStreams[0].controller.enqueue(new TextEncoder().encode('{\nnull\n')))
        await send([
            frame([...events, { seq: 4, kind: 'reported', agentId: events[2].agentId, at: 'bad date' }]),
            frame([events[0], events[2]]), frame(events),
        ])
        await rows.getByText('执行中').waitFor()
        await page.clock.fastForward(20000)
        await send([]) // Hub heartbeat
        await page.clock.fastForward(20000)
        assert.equal(await page.evaluate(() => window.demoStreams[0].signal.aborted), false)
        await page.clock.fastForward(20000)
        await page.waitForFunction(() => window.demoStreams[0].signal.aborted)
        await page.waitForFunction(() => window.demoStreams.length === 2)
        await rows.getByText('执行中').waitFor()
        const reported = [...events, { seq: 4, kind: 'reported', agentId: events[2].agentId, at }]
        await send([frame(reported), frame(events)])
        await rows.getByText('已提交反馈').waitFor()
        await click('打开对话 乙组')
        await page.waitForFunction(() => window.demoStreams.length === 3)
        assert.equal(await page.evaluate(() => window.demoStreams[1].signal.aborted), true)
        await send([frame(reported)])
        await page.locator('article .native-progress').getByText(/等待引擎上报子任务/).waitFor()
        chats[1].messages[1].progress = events.map(e => ({ ...e, agentId: e.agentId && 'native/554433221100' }))
        await rows.getByText(/554433221100/).waitFor() // list polling still works
        assert.equal(await rows.count(), 1)
        assert.deepEqual(errors, [])
    })

test('native progress names only observed children, tracks pending seats and waits for a separate receipt',
    { timeout: 45000 }, async t => {
        const { page, hub, errors, capture } = await workbench(t)
        const at = new Date().toISOString()
        const first = 'native/a20e55016f21', second = 'native/b50e44af8d13'
        const reply = { id: 'answer', role: 'assistant', text: '', at, nativeTeam: true, status: 'running',
            progressId: 'chat', progress: [] }
        const chats = [{ id: 'main', name: '开发主管', engine: 'codex', nativeTeam: true, messages: [
            { id: 'prompt', role: 'user', text: '组织两位子 Agent，分别检查接口和测试方案。', status: 'done', at }, reply,
        ] }]
        const steps = ['文案', '审阅'].map((name, i) => ({
            id: 'D' + (i + 1), memberId: name, goal: i ? '核对宣传内容' : '编写攻略', name,
            engine: i ? 'dsh' : 'claude-code', nativeTeam: !!i, after: i ? ['D1'] : [], groupId: 'g',
            status: 'pending', progressId: 'order' + i, progress: [],
        }))
        const task = { id: 'task', conversationId: 'main', text: '提交游戏攻略', stage: 'running', mode: 'auto',
            groupId: 'g', result: '', steps, createdAt: new Date(Date.now() + 1000).toISOString() }
        const projects = [{ id: 'p', name: '发行组', members: steps.map(s => ({ ...s, id: s.name })),
            groups: [{ id: 'g', name: '发行组', parentId: null, memberIds: ['文案', '审阅'] }], tasks: [task] }]
        const send = await simulateProgress(page, chats, projects, { acp: true, nativeTeam: true, progress: true })
        const log = page.getByRole('log', { name: '对话记录' })
        const personal = log.locator('article .native-progress')
        const plan = log.locator('.team-turn .auto-proposal')
        const state = i => plan.locator('summary [data-state]').nth(i)
        const stream = (progressId, ...events) => ({ progressId, progress: events.map(([kind, agentId = ''], i) =>
            ({ kind, agentId, seq: i + 1, at })) })
        const chat = [['started'], ['assigned', first], ['started', first]]
        try {
            await page.goto(hub.url)
            await personal.getByText(/等待引擎上报子任务/).waitFor()
            await page.waitForFunction(() => window.demoStreams.length === 1)
            assert.equal(await personal.locator('.subtask-row').count(), 0)
            await send([stream('chat', ...chat), stream('order0', ['started'])])
            await personal.locator('[data-agent-id="' + first + '"][data-kind=started]').waitFor()
            assert.equal(await personal.locator('.subtask-row').count(), 1)
            assert.equal(await state(0).innerText(), '执行中')
            assert.equal(await state(1).innerText(), '等待前置交付')
            chat.push(['reported', first], ['assigned', second], ['started', second])
            await send([stream('chat', ...chat), stream('order0', ['started'], ['reported']),
                stream('order1', ['started'], ['assigned', second], ['started', second])])
            await personal.getByText('1 名子 Agent 已反馈').waitFor()
            await plan.locator('.native-progress .subtask-row[data-kind=started]').waitFor()
            assert.equal(await state(0).innerText(), '已反馈')
            assert.equal(await state(1).innerText(), '执行中')
            assert.equal(await personal.locator('.subtask-row[data-kind=reported]').count(), 1)
            await capture('progress-native')
            await log.getByRole('button', { name: '查看流程' }).click()
            const flow = page.getByRole('dialog')
            await flow.locator('.odc-node[data-state=submitted]').waitFor()
            await flow.locator('.odc-node[data-state=working]').waitFor()
            await flow.getByRole('button', { name: '关闭流程' }).click()
            chat.push(['reported', second], ['synthesizing'], ['reported'])
            await send([stream('chat', ...chat), stream('order1', ['started'], ['assigned', second],
                ['started', second], ['reported', second], ['rejected'])])
            await personal.getByText('2 名子 Agent 已反馈').waitFor()
            await plan.locator('summary [data-state=rejected]').waitFor()
            assert.equal(await state(1).innerText(), '拒绝交付')
            assert.equal(await log.locator('.native-receipts').count(), 0)
            Object.assign(reply, { progressId: undefined, progress: stream('chat', ...chat).progress, status: 'done',
                children: [first.slice(7), second.slice(7)], text: '已完成检查' })
            await log.locator('.native-receipts').waitFor()
            await personal.locator('.subtask-history summary').click()
            await personal.locator('li[data-seq="9"]').waitFor()
            assert.match(await personal.innerText(), /原生子 Agent · a20e55016f21/)
            assert.equal(await personal.locator('.subtask-live').count(), 0)
            assert.deepEqual(errors, [])
        } catch (error) {
            await capture('progress-native-failure')
            t.diagnostic((await page.locator('body').innerText()).slice(-1700))
            throw error
        }
    })

test('one live stream routes split snapshots to the right conversation and order, replays safely and closes on cancellation',
    { timeout: 45000 }, async t => {
        const { page, hub, errors, capture } = await workbench(t)
        const at = new Date().toISOString()
        const agentId = key => 'agent/' + key + '/profile'
        const [writer, artist, editor, audit] = ['copy', 'art', 'test', 'audit'].map(agentId)
        const members = [
            { agentId: writer, name: '文案员', engine: 'dsh' },
            { agentId: artist, name: '美术员', engine: 'claude-code' },
            { agentId: editor, name: '测试员', engine: 'codex' },
            { agentId: audit, name: '审计员', engine: 'codex' },
        ].map(m => ({ ...m, depth: 1 }))
        const delegation = { autonomous: true, members }
        const capabilities = { acp: true, subteams: true, autonomous: true, progress: true }
        const steps = [{ id: 'D1', memberId: 'manager', goal: '核对宣传内容', name: '复核主管', engine: 'codex',
            groupId: 'g', delegation, status: 'pending', progressId: 'team', progress: [] }]
        const task = { id: 'task', conversationId: 'main', text: '复核交付清单', stage: 'running', mode: 'auto',
            groupId: 'g', result: '', steps, createdAt: new Date(Date.now() + 1000).toISOString() }
        const projects = [{ id: 'p', name: '发行组', members: [{ id: 'manager', name: '复核主管', engine: 'codex' }],
            groups: [{ id: 'g', name: '发行组', parentId: null, memberIds: ['manager'] }], tasks: [task] }]
        const reply = { id: 'answer', role: 'assistant', text: '', at, delegation, status: 'running',
            progressId: 'chat', progress: [] }
        const chats = [{ id: 'main', name: '交付主管', engine: 'codex', delegation, messages: [
            { id: 'prompt', role: 'user', text: '准备战斗回放的介绍文字和配图，完成后检查', status: 'done', at }, reply,
        ] }]
        const send = await simulateProgress(page, chats, projects, capabilities)
        const progress = []
        const push = (kind, agentId = '', rest = {}) => progress.push({ seq: progress.length + 1, at, kind, agentId, ...rest })
        const current = () => ({ progressId: 'chat', progress: [...progress] })
        const turn = page.getByRole('log', { name: '对话记录' })
        const personal = turn.locator('article .subtask-live')
        const group = turn.locator('.team-turn .subtask-live')
        const row = id => personal.locator('[data-agent-id="' + id + '"]')
        try {
            await page.goto(hub.url)
            await turn.getByRole('group', { name: '子团队协作' }).nth(1).waitFor()
            await page.waitForFunction(() => window.demoStreams.length === 1)
            push('planning')
            const stale = current()
            await send([stale])
            await personal.getByText(/交付主管 · 规划中/).waitFor()
            push('assigned', writer, { attempt: 1, goal: '撰写回放说明', after: [] })
            push('assigned', artist, { attempt: 1, goal: '制作配图', after: [] })
            push('assigned', editor, { attempt: 1, goal: '检查文案和配图', after: [writer, artist] })
            push('started', writer, { attempt: 1 })
            push('started', artist, { attempt: 1 })
            const order = { progressId: 'team', progress: [progress[0],
                { ...progress[1], goal: '仅限工单的校对任务' }] }
            await send([order, current(), stale])
            await personal.getByText('2 人并行执行').waitFor()
            await row(editor).getByText('等待前置反馈').waitFor()
            await group.getByText('仅限工单的校对任务').waitFor()
            assert.equal(await personal.getByText('仅限工单的校对任务').count(), 0)
            await capture('progress-parallel')
            push('reported', artist, { attempt: 1 })
            push('reported', writer, { attempt: 1 })
            push('started', editor, { attempt: 1 })
            await send([current()])
            await row(editor).getByText('执行中').waitFor()
            await page.evaluate(() => window.demoStreams[0].controller.close())
            await page.waitForFunction(() => window.demoStreams.length === 2)
            push('reported', editor, { attempt: 1 })
            push('reviewing', '', { attempt: 1 })
            push('returned', writer, { attempt: 1, feedback: '请补充回放倍速说明' })
            push('assigned', writer, { attempt: 2, goal: '撰写回放说明', after: [] })
            push('assigned', editor, { attempt: 2, goal: '检查文案和配图', after: [writer, artist] })
            push('started', writer, { attempt: 2 })
            await send([stale, current(), current()])
            await row(writer).getByText('重做中').waitFor()
            await row(writer).getByText(/退回意见 · 请补充回放倍速说明/).waitFor()
            await row(editor).getByText('等待前置重做').waitFor()
            await row(artist).getByText('已提交反馈').waitFor()
            await personal.scrollIntoViewIfNeeded()
            await capture('progress-rework')
            await page.setViewportSize({ width: 390, height: 844 })
            await personal.scrollIntoViewIfNeeded()
            assert.ok(await personal.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
            await capture('progress-mobile')
            await page.setViewportSize({ width: 1360, height: 1000 })
            const history = turn.locator('article .subtask-history')
            await history.locator('summary').click()
            await history.locator('li[data-seq="15"]').waitFor()
            assert.equal(await history.locator('li').count(), 15)
            await capture('progress-record')
            push('reported', writer, { attempt: 2 })
            push('started', editor, { attempt: 2 })
            push('reported', editor, { attempt: 2 })
            push('reviewing', '', { attempt: 2 })
            await send([current()])
            await personal.getByText(/复审中/).waitFor()
            push('accepted', '', { attempt: 2 })
            push('synthesizing')
            reply.progress = [...progress]
            await personal.getByText(/整理交付中/).waitFor() // polling catches up without another push
            push('cancelled')
            Object.assign(reply, { progressId: undefined, progress: [...progress], status: 'cancelled', text: '已停止本轮回复。' })
            await personal.waitFor({ state: 'detached' })
            await history.locator('li[data-kind=cancelled]').waitFor()
            assert.equal(await page.evaluate(() => window.demoStreams.at(-1).signal.aborted), false)
            Object.assign(steps[0], { progressId: undefined, progress: order.progress, status: 'failed' })
            task.stage = 'failed'
            await group.waitFor({ state: 'detached' })
            await page.waitForFunction(() => window.demoStreams.at(-1).signal.aborted)
            assert.equal(await page.evaluate(() => window.demoStreams.length), 2)
            assert.deepEqual(errors, [])
        } catch (error) {
            await capture('progress-failure')
            t.diagnostic((await page.locator('body').innerText()).slice(-1700))
            t.diagnostic(errors.join('\n'))
            throw error
        }
    })

// Keep transport, reconnect timers and server-side receipt collection running.
async function disablePeriodicListReads(page) {
    await page.addInitScript(() => {
        const interval = window.setInterval.bind(window)
        window.setInterval = (fn, ms, ...args) => [650, 15000].includes(ms) ? 0 : interval(fn, ms, ...args)
    })
}

test('a reconnect recovers an answer committed while offline without any new worker frame', async t => {
    const { page, hub, errors } = await workbench(t)
    const at = new Date().toISOString()
    const first = { at, seq: 1, kind: 'planning', agentId: '' }
    const reply = { id: 'reply', at, role: 'assistant', status: 'running', text: '', progressId: 'active',
        delegation: { autonomous: true, members: [{ agentId: 'agent/reader/profile', name: '核对员', depth: 1, engine: 'offline' }] } }
    const chats = [{ id: 'a', name: '主管', engine: 'offline', messages: [
        { id: 'question', at, role: 'user', status: 'done', text: '核对' }, reply,
    ] }]
    await disablePeriodicListReads(page)
    const send = await simulateProgress(page, chats, [], { progress: true, subteams: true })
    await page.goto(hub.url)
    await page.waitForFunction(() => window.demoStreams.length === 1)
    await send([{ progressId: 'active', progress: [first] }])
    const feed = page.locator('article .activity-feed')
    await feed.locator('li[data-kind=planning]').waitFor()
    await page.evaluate(() => window.demoStreams[0].controller.close())
    await page.waitForFunction(() => window.demoStreams[0].signal.aborted)
    Object.assign(reply, { status: 'done', text: '核对完成', progressId: undefined, delegated: [],
        progress: [first, { ...first, seq: 2, kind: 'synthesizing' }] })
    await page.getByText('核对完成', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.demoStreams.length), 2)
    assert.equal(await feed.getAttribute('data-mode'), 'history')
    assert.equal(await feed.locator('li').count(), 2)
    assert.deepEqual(errors, [])
})

test('live offline exercise reaches verified team and chat results without any periodic list reads',
    { timeout: 45000 }, async t => {
        const { page, hub, button, capture, errors } = await workbench(t, async options => {
            const previous = process.env.MARIANA_OFFLINE_WORK_MS
            try {
                process.env.MARIANA_OFFLINE_WORK_MS = '450'
                return await startHub(options)
            } finally {
                if (previous === undefined) delete process.env.MARIANA_OFFLINE_WORK_MS
                else process.env.MARIANA_OFFLINE_WORK_MS = previous
            }
        })
        const link = await prepareExercise(hub)
        await disablePeriodicListReads(page)
        const writes = []
        const streams = []
        page.on('request', req => {
            if (req.url().endsWith('/progress')) streams.push(req.postDataJSON())
            if (req.url().endsWith('/api') && /\.(approve|send)$/.test(req.postDataJSON().op)) writes.push(req.postDataJSON().op)
        })
        await page.goto(link)
        const team = page.locator('.team-turn')
        const sidebar = page.getByLabel('对话侧栏', { exact: true })
        const lead = button('打开对话 交付主管', sidebar)
        await lead.waitFor()
        await button('进行中', sidebar).click()
        assert.ok(await lead.isHidden())
        await button('批准并开工', team).click()
        await lead.waitFor()
        const feed = team.locator('.activity-feed')
        await feed.locator('li[data-kind=started]').nth(1).waitFor()
        assert.equal(await feed.getAttribute('data-mode'), 'live')
        await feed.locator('li[data-kind=returned]').waitFor()
        await feed.locator('li[data-kind=started][data-attempt="2"]').first().waitFor()
        await capture('sync-rework')
        await page.locator('.team-turn[data-stage=done]').waitFor()
        assert.ok(await lead.isHidden())
        assert.equal(await feed.locator('li').count(), 23)
        assert.match(await feed.innerText(), /随前置重做/)
        assert.equal(await feed.locator('li[data-kind=reported][data-attempt="2"]').count(), 2)
        assert.equal(streams.length, 1)
        await page.getByLabel('消息内容').fill('并行完成文案和设计，然后测试，退回文案重做')
        await button('发送消息').click()
        await lead.waitFor()
        const personal = page.locator('article .activity-feed')
        await personal.locator('li[data-kind=returned]').waitFor()
        await page.locator('article[data-status=done] .activity-feed[data-mode=history]').waitFor()
        assert.ok(await lead.isHidden())
        assert.equal(await personal.locator('li').count(), 21)
        assert.deepEqual(writes, ['project.approve', 'chat.send'])
        assert.equal(streams.length, 2)
        assert.ok(streams.every(body => body.watch === true))
        assert.deepEqual(errors, [])
    })

test('conversation shows both orders through real Hub pushes while project.list is frozen, and replays without dispatch',
    { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
        let gate
        const { page, hub, capture, errors, button } = await workbench(t, async options => {
            // Exercise the native workers and HTTP transport. Only the model
            // adapter is a fixture, in a private directory with no credentials.
            const name = '@agentclientprotocol/codex-acp'
            const adapter = path.join(options.home, 'node_modules', name)
            await mkdir(adapter, { recursive: true })
            await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name, bin: 'index.mjs' }))
            await copyFile(new URL('../../tests/fixtures/dispatch-acp.mjs', import.meta.url), path.join(adapter, 'index.mjs'))
            gate = path.join(adapter, 'await-progress')
            await writeFile(gate, '')
            const env = process.env
            try {
                process.env = { SystemRoot: env.SystemRoot, TMP: options.home, TEMP: options.home,
                    MARIANA_NODE: process.execPath, MARIANA_ACP_ROOT: options.home }
                return await startHub({ ...options, executable: env.MARIANA_HUB_HOST })
            } finally { process.env = env }
        })
        const token = (await (await fetch(hub.url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)[1]
        async function api(op, fields = {}) {
            const res = await fetch(hub.url + '/api', { method: 'POST', body: JSON.stringify({ op, ...fields }),
                headers: { origin: hub.url, 'x-hub-token': token, 'content-type': 'application/json' } })
            const result = await res.json()
            assert.ok(result.ok, result.error)
            return result.data
        }
        async function agent(name, fields) {
            const { agentId } = await api('agent.create', { name, engine: 'codex',
                model: 'model_' + name, instructions: 'ROLE_' + name, ...fields })
            await api('saveMemory', { scope: agentId, text: 'PRIVATE_' + name })
            return agentId
        }
        const subteam = []
        for (const [name, skill] of Object.entries({ Writer: 'copy', Artist: 'art', Editor: 'synthesis', Auditor: 'audit' })) {
            subteam.push(await agent(name, { skills: [skill] }))
        }
        const lead = await agent('Alpha', { subteam, autonomous: true })
        const { chatId: conversationId } = await api('chat.create', { agentId: lead })
        const { projectId, groupId } = await api('project.create', { name: 'Dispatch', assistant: { name: 'Planner' } })
        for (const agentId of [lead, await agent('Bravo')]) await api('project.add', { projectId, groupId, agentId })
        await api('project.auto', { projectId, groupId, requestId: crypto.randomUUID(), conversationId,
            text: 'Alpha prepares illustrated copy then Bravo accepts' })
        let frozen, streams = 0, polls = 0
        const writes = []
        page.on('dialog', dialog => dialog.accept())
        page.on('request', req => {
            if (req.url().endsWith('/progress')) streams++
            if (req.url().endsWith('/api')) {
                const op = req.postDataJSON().op
                if (op.startsWith('project.') && op !== 'project.list') writes.push(op)
            }
        })
        await page.route('**/api', async route => {
            const op = route.request().postDataJSON().op
            if (op === 'project.approve') {
                const response = await route.fetch()
                frozen = await response.json()
                return route.fulfill({ response })
            }
            if (frozen && op === 'project.list') {
                polls++
                return route.fulfill({ json: frozen })
            }
            return route.continue()
        })
        const turn = page.locator('.team-turn')
        const feed = turn.locator('.activity-feed')
        const rows = feed.locator('li[data-kind]')
        const sequence = () => rows.evaluateAll(nodes => nodes.map(n => [n.dataset.order, n.dataset.kind]))
        try {
            await page.goto(hub.url + '/#chat/' + conversationId)
            await button('批准并开工', turn).click()
            await feed.locator('li[data-kind=started]').nth(1).waitFor()
            assert.equal(await feed.getAttribute('data-mode'), 'live')
            assert.equal(await feed.locator('li[data-kind=reported]').count(), 0)
            await capture('activity-live')
            await rm(gate)
            await feed.locator('li[data-kind=returned]').getByText(/correct the title/).waitFor()
            await feed.locator('li[data-order=D2][data-kind=reported]').waitFor()
            assert.equal(await turn.getAttribute('data-stage'), 'running')
            assert.equal(await feed.locator('li[data-kind=started][data-attempt="2"]').count(), 2)
            assert.doesNotMatch(await feed.textContent(), /PRIVATE_|ROLE_|REPORT_|Auditor/)
            assert.ok(polls > 0)
            assert.equal(streams, 1)
            const live = await sequence()
            assert.equal(live.length, 23)
            frozen = undefined
            await turn.locator('[data-mode=history]').waitFor()
            await page.reload()
            await feed.locator('li[data-order=D2][data-kind=reported]').waitFor()
            assert.deepEqual(await sequence(), live)
            await button('查看退回意见', feed).click()
            assert.deepEqual(await sequence(), [['D1', 'returned']])
            assert.match(await rows.innerText(), /Alpha.*Writer/)
            await button('查看全部动态', feed).click()
            await button('回放过程', feed).click()
            await button('暂停回放', feed).click()
            assert.ok(await rows.count() < live.length)
            await button('继续回放', feed).click()
            await button('退出回放', feed).click()
            assert.deepEqual(await sequence(), live)
            assert.deepEqual(writes, ['project.approve'])
            assert.equal(streams, 1)
            assert.deepEqual(errors, [])
        } catch (error) {
            await capture('activity-failed')
            t.diagnostic((await turn.innerText({ timeout: 1000 }).catch(() => '')).slice(-1300))
            throw error
        }
    })

test('autonomous dispatch shows parallel work, dependent rework and unused seats in chat and manual projects',
    { timeout: 90000 }, async t => {
        const { page, button, capture, click, errors, library, add, reuse, autonomous, choose, dataDir } = await subteamLibrary(t)
        const goal = '并行完成文案和设计，然后测试，退回文案重做'
        const input = page.getByLabel('消息内容')
        const log = page.getByRole('log', { name: '对话记录' })
        const result = async group => {
            await group.getByText('已模拟完成', { exact: true }).waitFor()
            assert.equal(await group.getByLabel('已模拟完成').count(), 3)
            await group.locator('.subteam-row').filter({ hasText: '审计员' }).getByText('未派工').waitFor()
            await group.locator('.dispatch-details > summary').click()
            await group.getByText('第 1 步 · 并行 2 项').waitFor()
            await group.getByText('第 2 步 · 串行').waitFor()
            const jobs = group.locator('.dispatch-job')
            assert.equal(await jobs.count(), 3)
            await jobs.nth(0).getByText(/退回意见/).waitFor()
            assert.match(await jobs.nth(0).innerText(), /文案员/)
            assert.match(await jobs.nth(1).innerText(), /美术员/)
            assert.doesNotMatch(await jobs.nth(1).innerText(), /重做/)
            assert.match(await jobs.last().innerText(), /随前置重做/)
            assert.match(await jobs.last().innerText(), /依赖.*文案员.*美术员/)
            await group.getByText('复审通过', { exact: true }).waitFor()
        }
        try {
            const members = []
            for (const [name, skill] of [['文案员', '文案'], ['美术员', '设计'], ['测试员', '测试'], ['审计员', '审计']]) {
                members.push(await add(name, undefined, 'offline', '', { skill }))
                assert.equal(await autonomous.count(), 0)
            }
            const lead = await add('交付主管', members, 'offline', '', { autonomous: true })
            assert.ok(await autonomous.isChecked())
            assert.equal(await library.locator('.subteam-capabilities').count(), 4)
            await capture('autonomous-config')
            // Removing every child must clear the opt-in flag, even if a member is added again.
            for (const name of ['审计员', '测试员', '美术员', '文案员']) await button('移出 ' + name, library).click()
            assert.equal(await autonomous.count(), 0)
            for (const member of members) await choose.selectOption(member)
            assert.equal(await autonomous.isChecked(), false)
            await autonomous.check()
            await button('发起单聊', library).click()
            await input.fill(goal)
            await click('发送消息')
            const chat = log.getByRole('group', { name: '子团队协作' })
            await result(chat)
            const feed = log.locator('article .activity-feed')
            await feed.locator('li[data-kind=returned]').waitFor()
            assert.equal(await feed.locator('li[data-kind=started][data-attempt="2"]').count(), 2)
            assert.match(await feed.innerText(), /随前置重做/)
            await page.setViewportSize({ width: 1380, height: 1080 })
            await capture('autonomous-chat')
            await page.setViewportSize({ width: 390, height: 844 })
            assert.ok(await feed.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
            await chat.scrollIntoViewIfNeeded()
            assert.ok(await chat.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
            await capture('autonomous-mobile')
            await page.setViewportSize({ width: 1380, height: 1080 })
            await input.fill('这次请自行完成，不派工')
            await click('发送消息')
            const solo = chat.nth(1)
            await solo.getByText(/自主派工 · 自行完成/).waitFor()
            assert.equal(await solo.getByText('未派工').count(), 4)
            assert.equal(await solo.getByLabel('已模拟完成').count(), 0)
            await solo.locator('.dispatch-details > summary').click()
            await solo.getByText('自行完成', { exact: true }).waitFor()
            assert.equal(await solo.locator('.dispatch-job').count(), 0)
            await reuse(lead)
            await click('从这里开始任务')
            await page.getByRole('textbox', { name: '任务内容' }).fill('准备发布材料')
            await page.locator('.task-seat-picker summary').click()
            await page.getByLabel('交付主管本次分工').fill(goal)
            await click('提交开工方案')
            const group = page.getByRole('region', { name: '开工方案' }).getByRole('group', { name: '子团队协作' })
            await group.getByText(/批准后按目标和能力选人/).waitFor()
            assert.equal(await group.locator('.dispatch-details').count(), 0)
            await click('批准并开工')
            await result(group)
            await page.reload()
            await result(group)
            await capture('autonomous-project')
            const saved = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8'))
            const step = saved.projects[0].tasks[0].steps[0]
            assert.deepEqual(step.delegated, members.slice(0, 3))
            assert.deepEqual(step.coordination.decisions[0].jobs.map(j => j.attempts), [2, 1, 2])
            if (step.progress) {
                const history = group.locator('.subtask-history')
                await history.locator('summary').click()
                await history.locator('li[data-kind=returned]').waitFor()
                assert.equal(await history.locator('li').count(), step.progress.length)
                assert.match(await history.innerText(), /重新派工/)
                assert.equal(await group.locator('.subtask-live').count(), 0)
            }
            assert.deepEqual(errors, [])
        } catch (error) {
            await capture('autonomous-failure')
            t.diagnostic((await page.locator('body').innerText()).slice(-1500))
            throw error
        }
    })

test('nested autonomous calls require informed consent for both chat and project; declined work never dispatches',
    { timeout: 75000 }, async t => {
        const { page, errors, button, click, library, native, add, bind, reuse } = await subteamLibrary(t)
        const sent = []
        const prompts = []
        await page.route('**/api', async route => {
            const input = route.request().postDataJSON()
            if (!['chat.start', 'chat.send', 'project.auto', 'project.approve'].includes(input.op)) return route.continue()
            sent.push(input)
            await route.fulfill({ json: { ok: false, error: '已拦截自主派工' } })
        })
        await library.getByLabel('执行引擎').selectOption('codex')
        if (await native.isDisabled()) return
        const child = await add('分析员', undefined, 'dsh', 'vendor/flash', { skill: '资料分析' })
        await bind()
        const manager = await add('评审主管', child, 'claude-code', 'review[1m]', { autonomous: true })
        const lead = await add('项目总监', manager, 'codex', 'lead[low]')
        await button('编辑子 Agent 评审主管', library).getByText(/自主派工/).waitFor()
        await button('发起单聊', library).click()
        let accept = false
        page.on('dialog', async dialog => {
            prompts.push(dialog.message())
            if (accept) await dialog.accept()
            else await dialog.dismiss()
        })
        const send = async (name, op) => {
            accept = false
            const before = sent.length
            await click(name)
            assert.equal(sent.length, before)
            assert.match(prompts.at(-1), /自主派工/)
            assert.match(prompts.at(-1), /退回.*复审/)
            assert.match(prompts.at(-1), /前置报告/)
            assert.match(prompts.at(-1), /费用/)
            accept = true
            const submitted = page.waitForRequest(r => r.url().endsWith('/api') && r.postDataJSON().op === op)
            await click(name)
            const fields = (await submitted).postDataJSON()
            assert.equal(fields.confirmAutonomous, true)
            assert.equal(fields.confirmDelegation, true)
            assert.equal(fields.includeContext, true)
            assert.match(prompts.at(-1), /实际接单者/)
            assert.match(prompts.at(-1), /分析员/)
            await page.getByText('已拦截自主派工').filter({ visible: true }).waitFor()
            assert.equal(sent.length, before + 1)
        }
        await page.getByLabel('消息内容').fill('评审资料')
        await send('发送消息', 'chat.start')
        await reuse(lead)
        await click('从这里开始任务')
        await page.getByRole('textbox', { name: '任务内容' }).fill('评审资料')
        await click('提交开工方案')
        await send('批准并开工', 'project.approve')
        assert.doesNotMatch(JSON.stringify({ prompts, sent }), /PRIVATE_/)
        assert.deepEqual(errors, [])
    })

test('recheck and rollback clear only the source feedback after success and keep drafts on failure', async t => {
    const { page, hub, click, button, errors } = await workbench(t)
    const groupId = crypto.randomUUID()
    const member = { id: crypto.randomUUID(), name: '校对', engine: 'offline', instructions: '' }
    const group = { id: groupId, name: '验收', leadId: member.id, memberIds: [member.id], parentId: null }
    const task = (text, stage) => ({
        id: crypto.randomUUID(), groupId, text, stage, revision: crypto.randomUUID(), mode: 'auto',
        createdAt: new Date().toISOString(), result: '', steps: [{
            id: 'D1', memberId: member.id, name: member.name, engine: member.engine, groupId, goal: '核对',
            nodeId: 'node', attemptId: crypto.randomUUID(), after: [], status: 'succeeded',
            verification: { verifierId: 'check', status: 'passed' },
        }],
    })
    const other = task('另一任务', 'review')
    const prior = task('历史版本', 'done')
    const current = task('重验版本', 'verification_error')
    prior.rootTaskId = current.rootTaskId = prior.id
    prior.nextId = current.id
    current.parentId = prior.id
    current.steps[0].status = 'failed'
    current.steps[0].verification.status = 'error'
    const project = { id: groupId, name: group.name, groups: [group], members: [member], tasks: [current, prior, other] }
    const pathFor = row => hub.url + '/#team/' + groupId + '/' + groupId + '/' + row.id
    let checks = 0
    await page.route('**/api', async route => {
        const input = route.request().postDataJSON()
        if (!['project.list', 'project.recheck', 'project.rollback'].includes(input.op)) return route.continue()
        const data = { projects: [project], capabilities: {}, projectId: project.id, groupId, taskId: input.taskId }
        if (input.op === 'project.recheck') {
            if (++checks === 1) return route.fulfill({ json: { ok: false, error: '重验请求失败' } })
            if (checks === 2) current.error = '验收器仍不可用'
            else {
                delete current.error
                current.stage = 'review'
                current.steps[0].status = 'succeeded'
                current.steps[0].verification.status = 'passed'
            }
        }
        if (input.op === 'project.rollback') {
            const child = task('回滚版本', 'pending')
            child.parentId = current.id
            current.nextId = data.taskId = child.id
            current.stage = 'rejected'
            project.tasks.unshift(child)
        }
        await route.fulfill({ json: { ok: true, data } })
    })
    const review = page.getByLabel('验收反馈', { exact: true })
    const revision = page.getByLabel('修改意见', { exact: true })
    await page.goto(pathFor(other))
    await review.fill('另一任务的意见')
    await page.goto(pathFor(current))
    await revision.fill('保留修改草稿')
    await click('仅重验此产物')
    await page.getByText('重验请求失败', { exact: false }).first().waitFor()
    assert.equal(await revision.inputValue(), '保留修改草稿')
    await click('仅重验此产物')
    await page.getByText('验收器仍不可用').first().waitFor()
    assert.equal(await revision.inputValue(), '保留修改草稿')
    await click('仅重验此产物')
    await button('验收通过').waitFor()
    assert.equal(await review.inputValue(), '')
    assert.equal(await page.locator('.previous-note').count(), 0)
    await review.fill('本版未提交意见')
    await page.locator('.auto-proposal li summary').first().click()
    await page.getByRole('button', { name: /^回滚到/ }).click()
    await button('批准并开工').waitFor()
    await page.goto(pathFor(current))
    await page.getByRole('heading', { name: current.text }).waitFor()
    assert.equal(await page.locator('.previous-note').count(), 0)
    await page.goto(pathFor(other))
    await review.waitFor()
    assert.equal(await review.inputValue(), '另一任务的意见')
    assert.deepEqual(errors, [])
})

test('workbench renders partial rework UI and preserves reused steps across versions',
    { timeout: 45000 }, async t => {
        const { page, hub, errors, click, button, createProjectTeam } = await workbench(t)
        await page.goto(hub.url + '/#team')
        await createProjectTeam()
        await click('从这里开始任务')
        await click('助理拆单')
        await page.getByRole('textbox', { name: '任务内容' }).fill('并行开发战斗回放功能和撰写回放说明，然后测试战斗回放')
        await click('生成开工方案')
        await click('批准并开工')
        await button('验收通过').waitFor()

        // Expand partial rework panel and select only D3
        await page.getByText('仅返工指定节点（保留已验收节点）').click()
        await page.locator('.auto-partial-targets label').filter({ hasText: 'D3' }).locator('input').check()
        await page.getByLabel('局部返工意见').fill('补充边界断言')
        await click('发起局部返工')

        // New version should be pending with D1/D2 reused and D3 pending
        await button('批准并开工').waitFor()
        const proposal = page.getByRole('region', { name: '开工方案' })
        assert.match(await proposal.innerText(), /重跑 1 \/ 复用 2/)
        assert.match(await proposal.innerText(), /复用上版/)
        await click('批准并开工')
        await button('验收通过').waitFor()
        await click('验收通过')
        await page.getByText('已验收的交付', { exact: true }).waitFor()
        assert.deepEqual(errors, [])
    })
