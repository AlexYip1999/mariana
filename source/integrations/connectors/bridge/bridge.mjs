// One trusted request and one final reply. Native jobs can opt in to a
// bounded stream of lifecycle events before the reply.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { resolveEngine, resolveNative } from './engines.mjs';

const identities = new Map([
    ['codex', '@agentclientprotocol/codex-acp'],
    ['claude-code', '@agentclientprotocol/claude-agent-acp'],
    ['dsh', 'deepseek-harness-acp'],
]);

// Never return agent stderr, raw JSON-RPC errors, thoughts, or partial responses.
class Failure extends Error {}

// Keep credential-bearing RPC diagnostics on the adapter side of the pipe.
function requiresAgreement(message) {
    return typeof message === 'string' && message.includes('403') && message.includes('CodeMaker Hub') &&
        message.includes('尚未确认使用协议');
}

function modelChoice(engine, model, option) {
    const values = option?.options?.flatMap(o => o.options?.map(item => item.value) ?? [o.value]) ?? [];
    if (values.includes(model)) return model;
    // DSH advertises JSON-encoded [provider, model] pairs. Match the full
    // provider/model ID against its catalog, never infer a route from a label.
    const slash = model.indexOf('/');
    if (engine === 'dsh' && slash > 0 && slash < model.length - 1) {
        const route = JSON.stringify([model.slice(0, slash), model.slice(slash + 1)]);
        if (values.includes(route)) return route;
    }
    throw new Failure('model_unavailable');
}

async function* frames(stdout, meter) {
    stdout.setEncoding('utf8');
    let buffer = '';
    for await (const chunk of stdout) {
        meter.bytes += Buffer.byteLength(chunk);
        if (meter.bytes > 2_000_000) throw new Failure('protocol_limit');
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, end).trim();
            buffer = buffer.slice(end + 1);
            if (!line) continue;
            const message = JSON.parse(line);
            if (message?.jsonrpc !== '2.0') throw new Failure('invalid_frame');
            yield message;
        }
    }
    throw new Failure('disconnected');
}

async function exchange({ engine, operation, input, model: selected, artifactReply }, spec, requests) {
    // Claude ACP resolves its startup model before advertising the catalog.
    // Scope the hint to this subprocess and verify the exact selection again
    // after session/new, since the adapter permits fuzzy startup aliases.
    const claudeModel = engine === 'claude-code' && operation === 'execute' && selected;
    const child = spawn(spec.command, spec.args, {
        env: claudeModel ? { ...spec.env, ANTHROPIC_MODEL: claudeModel } : spec.env,
        windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const meter = { bytes: 0 };
    const incoming = frames(child.stdout, meter);
    child.on('error', () => child.stdout.destroy());
    child.stdin.on('error', () => child.stdout.destroy());
    const send = packet => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
    let sessionId;
    let answer = '';
    let messageId;
    let attemptedTool = false;
    let noticeError = false;
    let compact = false;

    // Exactly one outgoing request is outstanding. ACP may interleave notifications and client requests.
    async function call(id, method, params) {
        send({ id, method, params });
        for (;;) {
            const { value: frame } = await incoming.next();
            spec.onNativeFrame?.(frame);
            if (frame.method === undefined) {
                if (frame.id !== id) throw new Failure('invalid_response');
                if (requiresAgreement(frame.error?.data?.details) || requiresAgreement(frame.error?.message)) {
                    throw new Failure('agreement_required');
                }
                if (frame.error?.code === -32000) throw new Failure('authentication_required');
                if (frame.error && (method === 'session/set_model' || method === 'session/set_config_option')) {
                    throw new Failure('model_unavailable');
                }
                if (frame.error || !frame.result) throw new Failure(method + '_failed');
                return frame.result;
            }
            if (frame.id !== undefined) {
                attemptedTool = true;
                if (frame.method === 'session/request_permission') {
                    send({ id: frame.id, result: { outcome: { outcome: 'cancelled' } } });
                } else {
                    send({ id: frame.id, error: { code: -32601, message: 'Unsupported client method' } });
                }
                continue;
            }
            if (frame.method !== 'session/update' || !sessionId || frame.params?.sessionId !== sessionId) continue;
            const update = frame.params.update;
            if (update?.sessionUpdate === 'usage_update' && Number.isSafeInteger(update.size) && update.size > 0 &&
                Number.isSafeInteger(update.used) && update.used >= update.size * .75) compact = true;
            if (update?.sessionUpdate === 'notice' && update.severity === 'error') {
                if (requiresAgreement(update.message)) throw new Failure('agreement_required');
                noticeError = true;
            }
            if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
                throw new Failure('tools_disallowed');
            }
            if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
                if (typeof update.content.text !== 'string') throw new Failure('invalid_frame');
                // codex-acp 2.1 also emits service errors as untagged text before an end_turn.
                // Only real Codex message items carry their item ID. Never accept a diagnostic as evidence.
                if (engine === 'codex' && !update.messageId) {
                    if (!/^(Config warning|Warning): /.test(update.content.text)) noticeError = true;
                    continue;
                }
                if (update.messageId && messageId !== update.messageId) {
                    answer = '';
                    messageId = update.messageId;
                }
                answer += update.content.text;
                if (answer.length > (artifactReply === true ? 2_097_152 : 128_000)) throw new Failure('reply_limit');
            }
        }
    }

    try {
        const clientCapabilities = engine === 'codex' ? { session: { notices: {} } } : {};
        const info = await call(1, 'initialize', { protocolVersion: 1, clientCapabilities });
        if (info.protocolVersion !== 1 || info.agentInfo?.name !== identities.get(engine)) {
            throw new Failure('incorrect_adapter');
        }
        if (operation === 'probe') return identities.get(engine);
        const session = await call(2, 'session/new', {
            cwd: process.cwd(), mcpServers: [],
            ...(claudeModel && { _meta: { claudeCode: { options: {
                model: claudeModel, tools: [], allowDangerouslySkipPermissions: false,
            } } } }),
        });
        sessionId = session.sessionId;
        if (!sessionId || typeof sessionId !== 'string') throw new Failure('invalid_session');
        spec.onSession?.(sessionId);
        const model = selected ?? { codex: process.env.MARIANA_CODEX_MODEL, 'claude-code': process.env.MARIANA_CLAUDE_MODEL,
            dsh: process.env.MARIANA_DSH_MODEL }[engine];
        if (model) {
            const option = session.configOptions?.find(o => o.category === 'model' && o.type === 'select');
            // Older adapters only implement set_model, whose successful
            // response is empty. Prefer Claude's verifiable picker if present.
            if ((!claudeModel || !option) && session.models?.availableModels?.some(m => m.modelId === model)) {
                const reply = await call(4, 'session/set_model', { sessionId, modelId: model });
                if (reply.currentModelId !== undefined && reply.currentModelId !== model) throw new Failure('model_unavailable');
            } else {
                const value = modelChoice(engine, model, option);
                const reply = await call(4, 'session/set_config_option', { sessionId, configId: option.id, value });
                const effective = reply.configOptions?.find(o => o.id === option.id)?.currentValue;
                if ((claudeModel || effective !== undefined) && effective !== value) throw new Failure('model_unavailable');
            }
        }
        if (attemptedTool) throw new Failure('tools_disallowed');
        for (let turn = 1; ; turn++) {
            const result = await call(turn === 1 ? 3 : turn + 3, 'session/prompt',
                { sessionId, prompt: [{ type: 'text', text: input }] });
            if (attemptedTool) throw new Failure('tools_disallowed');
            if (result.stopReason === 'cancelled') throw new Failure('cancelled');
            if (noticeError) throw new Failure('engine_error');
            if (result.stopReason !== 'end_turn' || !answer.trim()) throw new Failure('incomplete_turn');
            if (!requests) return answer;
            const { inputTokens, cachedReadTokens } = result.usage ?? {};
            if (Number.isSafeInteger(inputTokens) && inputTokens >= 4096 &&
                Number.isSafeInteger(cachedReadTokens) && cachedReadTokens >= 0 &&
                cachedReadTokens < inputTokens * .25) compact = true;
            process.stdout.write(JSON.stringify({ ok: true, turn, text: answer, compact }) + '\n');
            const line = await requests.next();
            if (line.done) return;
            const next = parse(line.value);
            if (next.turn !== turn + 1 || next.operation !== operation || next.engine !== engine ||
                next.model !== selected || next.nativeTeam || next.artifactReply) throw new Failure('invalid_request');
            answer = '';
            messageId = undefined;
            compact = false;
            meter.bytes = 0;
            input = next.input;
        }
    } finally {
        child.stdin.destroy();
        child.stdout.destroy();
        child.kill();
    }
}

const digest = id => createHash('sha256').update(id).digest('hex').slice(0, 12);

function proof(ids) {
    if (!Array.isArray(ids) || ids.length !== 2 || new Set(ids).size !== 2 ||
        ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 512)) throw new Failure('native_unverified');
    return { children: ids.map(digest) };
}

// Only emit transitions confirmed by an engine's existing verifier. The
// final receipt is still checked independently, including after a failed run.
function reporter() {
    const states = new Map();
    return (kind, id) => {
        if (typeof id !== 'string' || !id.trim() || id.length > 512) return;
        const agentId = 'native/' + digest(id);
        if (kind === 'started') {
            if (states.has(agentId) || states.size >= 2) return;
        } else if (kind !== 'reported' || states.get(agentId) !== 'started') return;
        states.set(agentId, kind);
        process.stdout.write(JSON.stringify({ progress: { kind, agentId } }) + '\n');
    };
}

async function delegate({ engine, input, model, progress }) {
    let spec;
    try { spec = resolveNative(engine); }
    catch { throw new Failure('native_unavailable'); }
    try {
        const run = engine === 'codex' ? (await import('./native-codex.mjs')).runCodex :
            engine === 'dsh' ? (await import('./native-dsh.mjs')).runDsh :
                (await import('./native-claude.mjs')).runClaude;
        const result = await run({ input, model, spec, exchange, proof, Failure,
            progress: progress === true ? reporter() : undefined });
        if (!result?.nativeTeam || typeof result.text !== 'string' || !result.text.trim() ||
            Buffer.byteLength(result.text) > 65536) throw new Failure('native_unverified');
        return { ok: true, text: result.text, nativeTeam: result.nativeTeam };
    } catch (err) {
        if (err instanceof Failure) throw err;
        throw new Failure('native_failed');
    }
}

function parse(data) {
    if (data.length > 512_000) throw new Failure('input_limit');
    const request = JSON.parse(data);
    if (!identities.has(request?.engine) || !['probe', 'execute'].includes(request.operation) ||
        (request.operation === 'execute' && (typeof request.input !== 'string' || !request.input.trim()))) {
        throw new Failure('invalid_request');
    }
    // Model selection is a single host-approved ID. Never turn model output
    // into executable paths, extra switches or a process-wide preference.
    if (request.model !== undefined && (typeof request.model !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,127}$/.test(request.model))) {
        throw new Failure('model_unavailable');
    }
    return request;
}

async function main() {
    const lines = process.argv[2] === '--role-session'
        ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : null;
    const requests = lines?.[Symbol.asyncIterator]();
    try {
        let data = '';
        if (requests) data = (await requests.next()).value;
        else {
            process.stdin.setEncoding('utf8');
            for await (const part of process.stdin) {
                data += part;
                if (data.length > 512_000) throw new Failure('input_limit');
            }
        }
        const request = parse(data);
        if (requests && (request.turn !== 1 || request.operation !== 'execute' || request.nativeTeam ||
            request.artifactReply)) throw new Failure('invalid_request');
        return await dispatch(request, requests);
    } finally {
        lines?.close();
    }
}

async function dispatch(request, requests) {
    if (request.nativeTeam === true && request.operation === 'execute') return delegate(request);
    if (request.nativeTeam !== undefined && request.nativeTeam !== false) throw new Failure('invalid_request');
    let spec;
    try {
        spec = resolveEngine(request.engine);
    } catch {
        throw new Failure('adapter_unavailable');
    }
    const text = await exchange(request, spec, requests);
    if (!requests) return { ok: true, text };
}

const reply = await main().catch(error => ({
    ok: false, code: error instanceof Failure ? error.message : 'protocol_error',
}));
if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
