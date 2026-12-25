import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const { name } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const log = new URL('../../../calls.ndjson', import.meta.url);
const sessionId = randomUUID();
const previous = [];
const send = packet => console.log(JSON.stringify({ jsonrpc:'2.0', ...packet }));
for await (const line of createInterface({input:process.stdin})) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
        send({id, result:{protocolVersion:1, agentInfo:{name}}});
    } else if (method === 'session/new') {
        send({id, result:{sessionId}});
    } else if (method === 'session/prompt') {
        const prompt = params.prompt[0].text;
        const request = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n')));
        const text = request.artifact;
        appendFileSync(log, JSON.stringify({ sessionId, pid:process.pid, text, prompt, request, previous })+'\n');
        if (text.includes('断开')) process.exit(1);
        const update = data => send({ method:'session/update', params:{sessionId,update:data} });
        if (text.includes('高占用')) update({sessionUpdate:'usage_update',size:10000,used:8100});
        const usage = text.includes('低缓存') ? {inputTokens:5200,cachedReadTokens:120} : undefined;
        const evidence = text.includes('超长') ? 'a'.repeat(5000) : '交付 ' + text;
        const output = JSON.stringify({order:request.order, decision:'approved', evidence});
        update({sessionUpdate:'agent_message_chunk', messageId:'msg-'+id, content:{type:'text',text:output}});
        previous.push(text);
        send({id,result:{stopReason:'end_turn',usage}});
    }
}
