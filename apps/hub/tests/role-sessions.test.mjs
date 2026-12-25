import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, copyFile, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { openHost } from '../native.mjs';
import { createService } from '../service.mjs';
import { createRoleSessions } from '../role-sessions.mjs';
import { configuration, stampVerification } from '../delivery.mjs';

const options = {skip:process.platform !== 'win32',timeout:40000};
async function workspace(context) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(),'mariana-lived-')));
    const dataDir = path.join(home,'data');
    await mkdir(dataDir);
    const name = '@agentclientprotocol/claude-agent-acp';
    const dir = path.join(home,'node_modules',name);
    await mkdir(dir,{recursive:true});
    await copyFile(new URL('./fixtures/pooled-acp.mjs',import.meta.url),path.join(dir,'index.mjs'));
    await writeFile(path.join(dir,'package.json'),JSON.stringify({name,bin:'index.mjs'}));
    const env = process.env;
    let host;
    try {
        process.env = {SystemRoot:env.SystemRoot,TEMP:home,TMP:home,MARIANA_ACP_ROOT:home,MARIANA_NODE:process.execPath};
        host = openHost(env.MARIANA_HUB_HOST || fileURLToPath(new URL('../../../build/vs2022/bin/Debug/agent-hub-host.exe',import.meta.url)));
    } finally { process.env = env; }
    context.after(async () => {
        await host.close();
        await rm(home,{recursive:true,force:true,maxRetries:5});
    });
    const api = await createService({home,dataDir,host});
    const {projectId,groupId}=await api({op:'project.create',name:'邮件',assistant:{name:'调度台'}});
    const run = (action,fields={}) => api({op:'project.'+action,projectId,groupId,...fields});
    await run('organization',{enabled:true});
    for (const title of ['货款岗','信誉岗']) await run('add',{name:title,engine:'claude-code',skills:[title],instructions:title+'专属'});
    const chat = async title => (await api({op:'chat.create',name:title,engine:'offline'})).chatId;
    const main = await chat('主会话');
    const plan = async (text,conversationId=main) => {
        const result = await run('auto',{text,conversationId,schemaVersion:2,requestId:randomUUID()});
        return result.projects[0].tasks[0];
    };
    const latest = async id => {
        for (let count=0;count<400;count++) {
            const task = (await run('list')).projects[0].tasks.find(item=>item.id===id);
            if (task.stage!=='running') return task;
            await wait(20);
        }
        throw Error('执行超时');
    };
    const approve = async (proposal,retain=true,extra={}) => {
        if (retain) assert.ok(proposal.roleOffer);
        await run('approve',{taskId:proposal.id,revision:proposal.revision,confirm:true,requestId:randomUUID(),
            ...(retain && {roleSessionPin:proposal.roleOffer.pin}),...extra});
        return latest(proposal.id);
    };
    const review = async (task,decision='accept') => {
        assert.equal(task.stage,'waiting_human_review',task.error);
        for (const step of task.steps) {
            await run('node_review',{taskId:task.id,stepId:step.id,revision:task.revision,
                attemptId:step.attemptId,decision,feedback:'测试'});
            if (decision==='reject') return;
        }
        await run('review',{taskId:task.id,decision:'accept',revision:task.revision});
    };
    const work = async (text,conversationId=main,retain=true) => {
        const proposal = await plan(text,conversationId);
        const task = await approve(proposal,retain);
        await review(task);
        return latest(task.id);
    };
    const calls = async () => (await readFile(path.join(home,'calls.ndjson'),'utf8')).trim().split(/\r?\n/).map(line=>JSON.parse(line));
    return {main,run,chat,plan,approve,review,work,calls,api,home,dataDir};
}

test('reuse keeps a real ACP process and session per approved member, never across chats',options,async context=>{
    const {main,chat,work,calls,dataDir}=await workspace(context);
    const first = await work('并行货款岗甲和信誉岗甲');
    const next = await work('并行货款岗乙和信誉岗乙');
    assert.deepEqual(next.steps.map(step=>step.roleRun.mode),['continue','continue']);
    const other = await chat('另一主会话');
    await work('只需货款岗丙',other);
    await work('只需货款岗丁',main);
    const records = await calls();
    assert.equal(records.length,6);
    const sessions = new Map(records.slice(0,2).map(row=>[row.request.order,row]));
    assert.equal(new Set([...sessions.values()].map(row=>row.pid)).size,2);
    for (const row of records.slice(2,4)) {
        const original = sessions.get(row.request.order);
        assert.equal(row.sessionId,original.sessionId);
        assert.equal(row.pid,original.pid);
        assert.deepEqual(row.previous,[first.text]);
        assert.doesNotMatch(row.prompt,/专属/);
        assert.equal(row.request.lastApproved,undefined);
    }
    assert.equal(records[4].previous.length,0);
    assert.notEqual(records[4].sessionId,sessions.get('D1').sessionId);
    assert.deepEqual(records[5].previous,[first.text,next.text]);
    assert.doesNotMatch(await readFile(path.join(dataDir,'projects.json'),'utf8'),/"roleSession"|"roleSessionPin"/);
});

test('retention is opt-in, rejects stale pins, pending reviews, cancelled and failed work',options,async context=>{
    const {main,run,work,plan,approve,review,calls}=await workspace(context);
    await work('只需货款岗一',main,false);
    const first = await work('只需货款岗二');
    assert.equal(first.steps[0].roleRun.mode,'fresh');
    const stale = await plan('只需货款岗三');
    await run('role_clear',{conversationId:main,confirm:true});
    await assert.rejects(approve(stale),/岗位会话/);
    const pending = await approve(await plan('只需货款岗四'));
    assert.equal((await plan('只需货款岗等待')).roleOffer,undefined);
    await review(pending,'reject');
    const rejected = await work('只需货款岗五');
    assert.equal(rejected.steps[0].roleRun.mode,'fresh');
    const cancelled = await approve(await plan('只需货款岗取消'));
    await run('cancel',{taskId:cancelled.id,revision:cancelled.revision});
    const failed = await approve(await plan('只需货款岗断开'));
    assert.equal(failed.stage,'failed');
    await work('只需货款岗六');
    const records = await calls();
    assert.equal(records.length,7);
    assert.equal(records.filter(row=>row.text.includes('断开')).length,1);
    assert.ok(records.at(-1).previous.length===0);
});

test('context pressure and low cache rebuild from the last approved result without another model call',options,async context=>{
    const {work,calls}=await workspace(context);
    await work('只需货款岗高占用');
    const rebuilt = await work('只需货款岗低缓存');
    assert.equal(rebuilt.steps[0].roleRun.mode,'checkpoint');
    const third = await work('只需货款岗正常');
    assert.equal(third.steps[0].roleRun.mode,'checkpoint');
    const records = await calls();
    assert.equal(records.length,3);
    assert.equal(new Set(records.map(row=>row.sessionId)).size,3);
    assert.equal(records[1].request.lastApproved,'交付 只需货款岗高占用');
    assert.equal(records[2].request.lastApproved,'交付 只需货款岗低缓存');
    assert.doesNotMatch(records[2].prompt,/高占用/);
});

test('changes to skills or attached memory cannot carry a previous private turn forward',options,async context=>{
    const {work,run,plan,approve,review,api,calls,main}=await workspace(context);
    const first = await work('只需货款岗旧配置');
    const memberId=first.steps[0].memberId;
    const project=(await run('list')).projects[0];
    await run('skills',{memberId,skills:['货款岗','新职责']});
    const second=await work('只需货款岗新配置');
    assert.equal(second.steps[0].roleRun.mode,'fresh');
    await api({op:'saveMemory',scope:'member/'+project.id+'/'+memberId,text:'仅本次附带'});
    await review(await approve(await plan('只需货款岗附带'),true,
        {includeContext:true,contextRevision:(await api({op:'index'})).contextRevision}));
    await work('只需货款岗撤销');
    const records=await calls();
    assert.match(records[2].prompt,/仅本次附带/);
    assert.doesNotMatch(records[3].prompt,/仅本次附带/);
    assert.equal(new Set(records.map(row=>row.sessionId)).size,4);
    assert.ok(records.every(row=>row.request.lastApproved===undefined));
    await api({op:'chat.remove',id:main,keepTasks:true});
    assert.ok((await run('list')).projects[0].tasks.every(task=>!task.hasRoleMemory));
});

test('idle leases sleep, expiry forgets checkpoints, and large deliveries are never truncated',async()=>{
    let clock=0;
    const released=[];
    const host={async call(input) {
        if(input.op==='role.release') released.push(input.key);
        return {present:true};
    }};
    const pool=createRoleSessions({host,capabilities:{roleSessions:{version:1,limit:1}},now:()=>clock});
    const member={id:randomUUID(),engine:'claude-code',name:'岗'};
    const project={id:randomUUID(),members:[member],intelligent:true,tasks:[]};
    const submit=async result=>{
        const task={mode:'auto',id:randomUUID(),stage:'pending',conversationId:'chat',schemaVersion:2,planId:randomUUID(),
            rootTaskId:randomUUID(),text:'新工单',steps:[{id:'D1',memberId:member.id,configDigest:configuration(member),
                engine:member.engine,status:'pending',humanGate:true,after:[],nodeId:'node',attemptId:randomUUID(),inputDigest:'input'}]};
        project.tasks.push(task);
        const rows=[{instructions:''}];
        await pool.stage(project,task,rows,{roleSessionPin:pool.offer(project,task).pin,confirm:true})();
        const step=task.steps[0];
        step.status='succeeded';
        step.result=result;
        stampVerification(task,step,{status:'passed',verifierId:'human',reviewer:'local-user'},result);
        task.stage='done';
        await pool.reconcile([project]);
        return rows[0].roleSession;
    };
    const initial=await submit('旧稿');
    clock+=121000;
    await pool.reconcile([project]);
    assert.deepEqual(released,[initial.key]);
    const restored=await submit('长'.repeat(2000));
    assert.equal(restored.checkpoint,'旧稿');
    clock+=121000;
    const clean=await submit('全文');
    assert.equal(clean.resume,false);
    assert.equal(clean.checkpoint,undefined);
    clock+=1800001;
    await pool.reconcile([project]);
    assert.equal((await submit('完全重建')).checkpoint,undefined);
});
