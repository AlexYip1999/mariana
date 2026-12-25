import test from 'node:test'
import { launch } from './launch.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { prepareExercise } from '../../hub/demo-progress.mjs'
import { join } from 'node:path'
export {test,sleep,prepareExercise,join}
export async function until(check, timeout = 6500) {
    const deadline = Date.now() + timeout
    do {
        if (await check()) return
        await sleep(60)
    } while (Date.now() < deadline)
    throw new Error('Timeout waiting for ' + check)
}
export async function client(t, opts={}) {
    const env = await launch(t, opts)
    const {app, page} = env
    const primary = await app.browserWindow(page)
    const url = new URL(page.url()).origin
    const api = await connection(url)
    const button = (name, p=page) => p.getByRole('button',{name,exact:true})
    const click = (name,p=page) => button(name,p).click()
    const startChat = async text => {
        await click('新建对话')
        await page.waitForURL('**/#chat/new')
        const input = page.getByLabel('消息内容',{exact:true})
        await input.and(page.locator(':focus')).waitFor()
        await input.fill(text)
        await click('发送消息')
        await page.waitForURL(/\/#chat\/[0-9a-f-]{36}$/)
        return page.url().split('/').at(-1)
    }
    const state = () => page.evaluate(()=>window.marianaDesktop.state())
    const other = async (fn = () => page.evaluate(()=>window.marianaDesktop.newWindow())) => {
        const next = app.waitForEvent('window',{timeout:7000})
        await fn()
        const tab=await next
        tab.setDefaultTimeout(7000)
        await tab.locator('#tab-chat').waitFor()
        return tab
    }
    return {...env, primary, url, api, button, click, state, other, startChat}
}
export async function connection(url) {
    const token = (await (await fetch(url)).text()).match(/name="hub-token" content="([a-f0-9]+)"/)?.[1]
    if (!token) throw new Error('missing test token')
    return async (op, fields={})=>{
        const response=await fetch(url+'/api',{method:'POST',headers:{origin:url,'content-type':'application/json','x-hub-token':token},body:JSON.stringify({...fields,op})})
        const result=await response.json()
        if(!result.ok) throw new Error(result.error)
        return result.data
    }
}
