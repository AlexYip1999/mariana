import assert from 'node:assert/strict'
import { client, test, until, prepareExercise } from './helpers.mjs'

async function sequence(d, team = 'studio') {
    const { page, button } = d
    await page.evaluate(() => { location.hash = 'teams' })
    if (team !== 'studio') await page.getByLabel('切换团队').selectOption(team)
    await button('启动并发布').waitFor()
    return page.locator('#dispatch textarea')
}

async function chat(d, name) {
    const {page, api} = d
    const { chatId } = await api('chat.create', { name, engine: 'offline' })
    await page.goto(new URL('/#chat/' + chatId, page.url()).href)
    await page.getByLabel('消息内容',{exact:true}).waitFor()
    return chatId
}

test('sequential dispatch reconciles lost responses, reload retries reuse the intent and later text survives', async t => {
    const d = await client(t)
    const {page, api, click, button} = d
    const field = await sequence(d)
    const ids = []
    let unavailable = false
    const text = '测试发布'
    const orders = async () => (await api('status', {id:'studio'})).tasks
    await page.route('**/api', async r => {
        const req = r.request().postDataJSON()
        if (unavailable && req.op === 'status') return r.abort()
        if (req.op !== 'dispatch') return r.continue()
        ids.push(req.task)
        const res = await r.fetch()
        assert.ok((await res.json()).ok)
        if (ids.length === 2) await field.fill('稍后发的内容')
        if (ids.length === 3) unavailable = true
        return r.abort()
    })
    await field.fill(text)
    await click('启动并发布')
    await page.locator('#task').waitFor()
    assert.equal(await field.inputValue(),'')
    assert.equal((await orders()).length,1)
    await field.fill(text)
    await click('发布任务')
    await until(async()=>await field.inputValue()==='稍后发的内容' && await button('发布任务').isEnabled())
    assert.notEqual(ids[1],ids[0])
    await click('发布任务')
    await page.locator('#sync-status').filter({hasText:'暂未更新'}).waitFor()
    unavailable = false
    await page.reload()
    await field.fill('稍后发的内容')
    await click('发布任务')
    await until(async()=>await field.inputValue()==='')
    assert.equal(ids[2],ids[3])
    assert.equal((await orders()).length,3)
    await api('stop',{id:'studio'})
})

test('dirty configuration, new conversation, proposal and acceptance notes survive switching without crossing tasks',async t=>{
    const d=await client(t,{MARIANA_OFFLINE_WORK_MS:'90'})
    const {page,click,api,button}=d
    await chat(d,'另一会话')
    const conversationId=await chat(d,'主会话')
    const info=page.getByLabel('岗位职责')
    const back=()=>click('打开对话 主会话')
    await click('对话配置')
    await info.fill('先核对需求')
    await click('打开对话 另一会话')
    await back()
    await click('对话配置')
    assert.equal(await info.inputValue(),'先核对需求')
    await click('保存配置')
    await click('新建对话')
    await page.waitForURL('**/#chat/new')
    await page.getByLabel('消息内容').fill('暂时没有保存')
    await back()
    await click('新建对话')
    await page.waitForURL('**/#chat/new')
    assert.equal(await page.getByLabel('消息内容').inputValue(),'暂时没有保存')
    await click('取消')
    await page.waitForURL('**/#chat/'+conversationId)
    assert.equal((await api('chat.list')).chats.length,2)
    const {projectId,groupId}=await api('project.create',{name:'发布检查',assistant:{name:'助理'}})
    await api('project.add',{projectId,groupId,name:'校对员',skills:['校对']})
    await api('project.auto',{projectId,groupId,text:'校对发布说明',conversationId,requestId:crypto.randomUUID()})
    const visit=async()=>{
        await button('打开待办').filter({hasText:'1'}).waitFor()
        await click('打开待办')
        await page.locator('.desktop-commands nav button').first().click()
    }
    await visit()
    await click('提出修改')
    const edit=page.getByLabel('修改意见'),feedback=page.getByLabel('验收反馈')
    await edit.fill('保留这段说明')
    await click('打开对话 另一会话')
    await visit()
    assert.equal(await edit.inputValue(),'保留这段说明')
    await click('取消修改')
    await click('批准并开工')
    await feedback.fill('请补充边界测试')
    await click('打开对话 另一会话')
    await visit()
    await click('对话配置')
    await click('对话配置')
    assert.equal(await feedback.inputValue(),'请补充边界测试')
    await click('退回修改')
    await click('提出修改')
    assert.equal(await edit.inputValue(),'')
})

test('a missed poll recovers and shared stop and restart keep the next draft intact',async t=>{
    const d=await client(t,{MARIANA_OFFLINE_WORK_MS:'110'})
    const {page,api,click,button}=d
    const field=await sequence(d)
    let miss=false
    await page.route('**/api',r=>{
        if(miss && r.request().postDataJSON().op==='status'){miss=false;return r.abort()}
        return r.continue()
    })
    await field.fill('检查执行报告')
    await click('启动并发布')
    await page.locator('#task').waitFor()
    miss=true
    await page.locator('#sync-status').filter({hasText:'暂未更新'}).waitFor()
    assert.ok(await button('发布任务').isDisabled())
    await page.locator('#sync-status').waitFor({state:'hidden'})
    await page.locator('#history').getByText('已完成').waitFor()
    await field.fill('下一个目标')
    const id='studio'
    const old=await api('status',{id})
    await api('stop',{id})
    await button('启动并发布').waitFor()
    await api('start',{id})
    await button('停止团队').waitFor()
    assert.equal(await field.inputValue(),'下一个目标')
    await assert.rejects(api('dispatch',{id,session:old.session,task:'stale',method:'',text:'旧订单'}))
    assert.equal((await api('status',{id})).tasks.length,0)
    await api('stop',{id})
})

test('secondary close and quit protect unsent drafts, primary hide remains silent',async t=>{
    const d=await client(t)
    const {app,primary,page,other}=d
    await chat(d,'会议记录')
    const b=await other()
    const secondary=await app.browserWindow(b)
    const input=p=>p.getByLabel('消息内容',{exact:true})
    await app.evaluate(({dialog})=>{
        globalThis.prompts=[]
        dialog.showMessageBox=async(...args)=>{
            const options=args.at(-1)
            globalThis.prompts.push(options.buttons[options.defaultId])
            return {response:globalThis.prompts.length===2?1:0}
        }
    })
    const prompts=()=>app.evaluate(()=>globalThis.prompts)
    await input(b).fill('独立草稿')
    await secondary.evaluate(w=>w.close())
    await until(async()=>(await prompts()).length===1)
    assert.equal(await input(b).inputValue(),'独立草稿')
    await secondary.evaluate(w=>w.close())
    await until(()=>b.isClosed())
    await input(page).fill('主窗口文本')
    await primary.evaluate(w=>w.close())
    assert.equal((await prompts()).length,2)
    await app.evaluate(({app})=>app.quit())
    await until(async()=>(await prompts()).length===3)
    assert.deepEqual(await prompts(),['继续编辑','继续编辑','继续编辑'])
    assert.equal(await input(page).inputValue(),'主窗口文本')
})
test('title selects a specific order, waiting condition, or one of two active chats',async t=>{
    const d=await client(t,{MARIANA_OFFLINE_WORK_MS:'3000'})
    const {page,api,click,other,button,state}=d
    await api('start',{id:'review'})
    await api('dispatch',{id:'review',task:'review-test',method:'build',text:'交付评审'})
    await button('查看顺序流程').filter({hasText:'等待条件'}).waitFor()
    const b=await other()
    await click('查看顺序流程',b)
    await b.locator('#task').waitFor()
    assert.equal(await b.getByLabel('切换团队').inputValue(),'review')
    assert.equal(await b.locator('#task').inputValue(),'review-test')
    await click('前往触发事件',b)
    assert.equal(await b.locator('#event [name=method]').inputValue(),'build')
    assert.equal((await api('status',{id:'review'})).tasks[0].stage,'waiting')
    await api('stop',{id:'review'})
    await page.bringToFront()
    const a=await chat(d,'内容讨论'),c=await chat(d,'测试讨论')
    await api('chat.send',{id:a,text:'进行核对'})
    await api('chat.send',{id:c,text:'进行检查'})
    await until(async()=>(await state()).active===2)
    for(const [id,name] of [[a,'内容讨论'],[c,'测试讨论']]){
        await click('查看执行中的工作')
        await page.locator('.desktop-commands nav button').filter({hasText:name}).click()
        await page.waitForURL('**/#chat/'+id)
    }
})
test('live task opens outside the chosen project and returns to the original filter',async t=>{
    const {api,click,page,url,button}=await client(t,{MARIANA_OFFLINE_WORK_MS:'700'})
    await prepareExercise({url})
    const {projectId}=await api('project.create',{name:'空白项目'})
    await page.keyboard.press('Alt+2')
    const filter=page.getByLabel('筛选项目')
    await filter.selectOption(projectId)
    const p=(await api('project.list')).projects.find(p=>p.tasks.length)
    const task=p.tasks[0]
    await api('project.approve',{projectId:p.id,taskId:task.id,revision:task.revision})
    await button('查看全局协作').filter({hasText:'执行中'}).waitFor()
    await click('查看全局协作')
    await page.waitForURL('**/#hive/'+task.id)
    await click('返回总览')
    assert.equal(await filter.inputValue(),projectId)
})
