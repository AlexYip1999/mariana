import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { client, test, until, prepareExercise, join } from './helpers.mjs'

test('selecting the same inbox task reopens it, protects settings, scrolls and restores focus', async t => {
    const {page, url, click, button} = await client(t)
    await prepareExercise({url})
    await button('打开待办').filter({hasText:'1'}).waitFor()
    const item = page.locator('.desktop-commands nav button').first()
    const inbox = async () => {
        await page.keyboard.press('Control+i')
        await item.click()
    }
    await inbox()
    await button('批准并开工').waitFor()
    const first = page.url()
    await click('收起任务')
    await button('展开任务').waitFor()
    await inbox()
    await button('批准并开工').waitFor()
    assert.equal(page.url(), first)
    await click('对话配置')
    await page.getByLabel('对话名称').fill('未保存的草稿')
    page.once('dialog', dialog => dialog.dismiss())
    await inbox()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByLabel('对话名称').inputValue(), '未保存的草稿')
    page.once('dialog', dialog => dialog.accept())
    await inbox()
    await button('批准并开工').waitFor()
    assert.equal(page.url(),first)
    await until(() => page.evaluate(() => document.activeElement?.matches('.team-turn') &&
        document.activeElement.getBoundingClientRect().top < window.innerHeight))
})

test('native JSON export can be cancelled, rejects invalid destinations, and reimports as an independent team', async t => {
    const {app, page, api, click, home} = await client(t)
    const target = join(home,'导出的配置.json')
    const original = (await api('index')).teams.find(team => team.id === 'studio')
    await app.evaluate(({dialog}, target) => {
        const results = [{canceled:true}, {filePath:target + '.txt'}, {filePath:target + '/missing.json'}, {filePath:target}]
        dialog.showSaveDialog = async () => results.shift()
    }, target)
    await page.evaluate(() => { location.hash = 'teams' })
    assert.equal(await page.evaluate(() => window.marianaDesktop.exportTeam('../invalid')), 'failed')
    for (const message of ['已取消导出','导出失败','导出失败','配置已导出']) {
        await click('导出配置')
        await page.locator('#notice').filter({hasText:message}).waitFor()
    }
    assert.deepEqual(JSON.parse(await readFile(target,'utf8')), original)
    await click('导入配置')
    await page.getByLabel('顺序流程配置').setInputFiles(target)
    await click('预览团队')
    await page.getByLabel('团队名称').fill('重新导入的团队')
    await click('保存团队')
    await until(async () => (await api('index')).teams.some(team => team.name === '重新导入的团队'))
    const {teams, active} = await api('index')
    const copy = teams.find(team => team.name === '重新导入的团队')
    assert.notEqual(copy.id,original.id)
    assert.deepEqual(copy.steps,original.steps)
    assert.deepEqual(teams.find(team => team.id === original.id),original)
    assert.deepEqual(active, [])
})

test('global collaboration preserves shared identity across leaving, rejoining and same-name replacements', async t => {
    const {page, api, open, app} = await client(t, {MARIANA_OFFLINE_WORK_MS:'120'})
    const {agentId} = await api('agent.create',{name:'共享编辑',engine:'offline'})
    async function assign(scope, person) {
        const {projectId} = scope
        const {memberId} = await api('project.add', {...scope, ...person})
        const {projects, taskId} = await api('project.propose', {...scope,text:'共享核对',memberIds:[memberId]})
        const task = projects.find(x => x.id === projectId).tasks.find(row => row.id === taskId)
        if (person.agentId) assert.equal(task.steps[0].profileId, person.agentId)
        await api('project.approve', {...scope, taskId, revision:task.revision})
        await until(async () => (await api('project.list')).projects.find(p => p.id === projectId)
            .tasks.find(row => row.id === taskId).stage === 'done')
        return memberId
    }
    const create = async name => {
        const {projectId, groupId} = await api('project.create',{name,assistant:{name:'项目助理'}})
        return {projectId,groupId}
    }
    const a = await create('项目甲')
    const b = await create('项目乙')
    let memberId = await assign(a,{agentId})
    await assign(b,{agentId})
    await page.locator('#tab-hive').click()
    const agents = page.locator('.hive-agent')
    await agents.first().waitFor()
    assert.equal(await agents.count(),1)
    const removed = await api('project.leave',{...a,memberId,confirm:true})
    assert.equal(removed.projects.find(p => p.id === a.projectId).tasks[0].steps[0].profileId, agentId)
    await page.reload()
    await agents.first().waitFor()
    assert.equal(await agents.count(),1)
    memberId = await assign(a,{agentId})
    await api('project.leave',{...a,memberId,confirm:true})
    await assign(a,{name:'共享编辑',engine:'offline'})
    await until(async () => (await agents.count()) === 2)
    await app.close()
    const next = await open()
    await next.page.locator('#tab-hive').click()
    await next.page.locator('.hive-agent').first().waitFor()
    assert.equal(await next.page.locator('.hive-agent').count(),2)
})

test('agent filters suspend a hidden profile and retain its draft even when no results match', async t => {
    const {page, api, url, click, button, capture} = await client(t)
    await prepareExercise({url})
    await button('打开待办').filter({hasText:'1'}).waitFor()
    await click('Agent 库')
    await click('选择 Agent 视觉设计师')
    const input = page.getByLabel('Agent 名称')
    await input.fill('我的视觉草稿')
    const scope = page.getByLabel('筛选 Agent 使用范围')
    await scope.selectOption('sub')
    await page.getByText(/当前筛选已隐藏/).waitFor()
    await capture(page,'filtered-draft')
    assert.ok(await page.locator('.library-content fieldset').evaluate(el =>
        el.disabled && el.inert && el.querySelector('input').matches(':disabled') &&
        el.querySelector('footer button:last-child').matches(':disabled')))
    await page.getByLabel('搜索 Agent').fill('不存在的角色')
    await page.getByText('没有匹配的 Agent').waitFor()
    await click('显示当前档案')
    assert.equal(await input.inputValue(),'我的视觉草稿')
    assert.equal(await scope.inputValue(),'all')
    await page.getByLabel('搜索 Agent').fill('交付主管')
    await click('选择 Agent 交付主管')
    await page.getByLabel('搜索 Agent').fill('')
    await click('选择 Agent 视觉设计师')
    assert.equal(await input.inputValue(),'我的视觉草稿')
    assert.ok(!(await api('agent.list')).profiles.some(p => p.name === '我的视觉草稿'))
})
