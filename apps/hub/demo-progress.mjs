// Run the same Hub and worker endpoints as normal. Only the example roster,
// private workspace and opt-in pacing of the offline workers are different.
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub } from './server.mjs';

export async function prepareExercise({ url }) {
    const html = await (await fetch(url)).text();
    const token = html.match(/name="hub-token" content="([a-f0-9]+)"/)?.[1];
    if (!token) throw new Error('请先构建 Hub 工作台。');
    async function api(op, fields) {
        const reply = await fetch(url + '/api', {
            method: 'POST', headers: { origin: url, 'content-type': 'application/json', 'x-hub-token': token },
            body: JSON.stringify({ op, ...fields }),
        });
        const result = await reply.json();
        if (!result.ok) throw new Error(result.error);
        return result.data;
    }

    const subteam = [];
    for (const [name, skill] of [['文案编辑', '文案'], ['视觉设计师', '设计'], ['测试工程师', '测试'], ['审计员', '审计']]) {
        const member = await api('agent.create', { name, engine: 'offline', skills: [skill] });
        subteam.push(member.agentId);
    }
    const { agentId } = await api('agent.create', { name: '交付主管', engine: 'offline', subteam, autonomous: true });
    const { chatId: conversationId, capabilities } = await api('chat.create', { agentId });
    if (!capabilities.progress || !capabilities.orderProgress) throw new Error('请构建支持实时进度的 agent-hub-host。');
    const { projectId, groupId } = await api('project.create', { name: '产品发布 · 实时演练', assistant: { name: '项目助理' } });
    const scope = { projectId, groupId };
    const lead = await api('project.add', { ...scope, agentId });
    const reviewer = await api('project.add', { ...scope, name: '发布经理', engine: 'offline' });
    const goal = '并行完成文案和设计，然后测试，退回文案重做';
    await api('project.propose', {
        ...scope, conversationId, memberIds: [lead.memberId, reviewer.memberId],
        text: '准备新版发布材料。' + goal + '，最后交给发布经理。',
        goals: [goal, '核对修订结果，汇总发布材料'],
    });
    return url + '/#chat/' + conversationId;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'mariana-exercise-')));
    process.env.MARIANA_OFFLINE_WORK_MS = '1650';
    const hub = await startHub({ home, dataDir: path.join(home, 'data'), port: Number(process.env.MARIANA_HUB_PORT ?? 0) });
    try {
        const link = await prepareExercise(hub);
        console.log('演练会话  ' + link);
        console.log('点击「批准并开工」观察离线成员实时协作。按 Ctrl+C 停止服务。');
        console.log('独立演练目录  ' + home);
        process.once('SIGINT', hub.close);
        process.once('SIGTERM', hub.close);
    } catch (error) {
        await hub.close();
        throw error;
    }
}
