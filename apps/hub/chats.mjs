import { createHash, randomUUID } from 'node:crypto';
import { SubmissionConflict } from './project-history.mjs';
import { childrenOf, confirmNative, engineError, RequestError } from './native.mjs';
import { checkRecord, confirmDelegation, executionMode, expandTeams, hasAutonomy, verifiedDelegates } from './subteams.mjs';
import { chatScope, contextLimit, teamContexts } from './resources.mjs';
import { jsonFile } from './storage.mjs';
import { restoreProgress } from './progress.mjs';

const engines = ['offline', 'codex', 'claude-code', 'dsh'];
const maxReply = 16384;
const busy = 'team already running or four active teams reached';
const interrupted = '本轮对话中断，未自动重试。';
const running = chat => chat.messages.at(-1)?.status === 'running';

function check(valid, message = '对话记录格式错误，请检查 chats.json。') {
    if (!valid) throw new RequestError(message);
}

function text(value, field, limit, optional = false) {
    check(typeof value === 'string' && value.isWellFormed() && !value.includes('\0') &&
        (optional || value.trim()) && Buffer.byteLength(value) <= limit, field + '格式错误或超过 ' + limit + ' 字节。');
    return value.trim();
}

function configuration(input) {
    return {
        name: text(input.name, '会话名称', 256),
        instructions: text(input.instructions ?? '', 'Agent 职责', 4096, true),
    };
}

function topic(value, firstMessage) {
    const manual = value === undefined ? '' : text(value, '对话标题', 256, true);
    if (manual) return { title: manual, titleSource: 'manual' };
    const source = firstMessage.replace(/\s+/gu, ' ');
    const characters = new Intl.Segmenter().segment(source);
    let result = '';
    let count = 0;
    for (const { segment } of characters) {
        if (++count > 36 || Buffer.byteLength(result + segment) > 256) break;
        result += segment;
    }
    return { title: result.trim() || '新对话', titleSource: 'auto' };
}

const requestKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function receipt(input) {
    const { requestId, op } = input;
    if (requestId === undefined && (op === 'chat.send' || op === 'chat.create')) return; // Pre-desktop callers.
    check(typeof requestId === 'string' && requestKey.test(requestId), '会话请求标识无效。');
    const draft = op.startsWith('chat.') ? input : input.conversationDraft;
    const config = [draft.name, draft.instructions, draft.engine, draft.agentId, draft.profileRevision];
    const turn = [input.id, input.text, input.agentRevision, input.confirm, input.confirmNativeTeam,
        input.confirmDelegation, input.confirmAutonomous, input.includeContext, input.contextRevision];
    let values;
    if (op === 'chat.create') values = config;
    else if (op === 'chat.send') values = turn;
    else if (op === 'chat.start') values = [...config, input.title, ...turn];
    else values = [...config, input.title, input.projectId, input.groupId, input.text, input.schemaVersion,
        input.confirmPlanner, input.plannerId, input.plannerModel, input.plannerRevision,
        input.includeContext, input.contextRevision, input.memberIds, input.goals];
    return { requestId, requestDigest: createHash('sha256').update(JSON.stringify([op, ...values])).digest('base64url') };
}

// Compare the original form, not the latest polled data behind that form.
// Independent changes (e.g. a rename and a new brief) can be merged.
function editedConfiguration(chat, current, input) {
    // An older independent client edits the identity's name. Shared clients
    // historically used name as a conversation alias, never a profile edit.
    const legacy = input.title === undefined;
    const fields = legacy && !current.agentId ? {
        ...configuration(input), title: text(input.name, '对话标题', 256),
    } :
        { title: text(legacy ? input.name : input.title, '对话标题', 256) };
    if (!legacy && !current.agentId && input.instructions !== undefined) {
        fields.instructions = text(input.instructions, 'Agent 职责', 4096, true);
    }
    let base = input.base;
    if (base !== undefined) {
        if (base && base.title === undefined) base = { ...base, title: base.name };
        check(base && Object.keys(fields).every(key => typeof base[key] === 'string') &&
            base.agentId === current.agentId, '会话关联的 Agent 已变化，请重新打开配置。');
        for (const key of Object.keys(fields)) {
            if (fields[key] === base[key]) fields[key] = current[key];
            else if (current[key] !== base[key] && fields[key] !== current[key]) {
                throw new SubmissionConflict('其他窗口已修改同一项配置，请核对最新值后再保存。');
            }
        }
    }
    if (fields.title !== undefined && fields.title !== current.title) fields.titleSource = 'manual';
    return { ...chat, ...fields };
}

function message(role, text, status) {
    return { id: randomUUID(), role, text, status, at: new Date().toISOString() };
}

function finish(reply, status, text) {
    return { ...reply, status, text, at: new Date().toISOString() };
}

function restore(data, profiles) {
    check(data?.version === 1 && Array.isArray(data.chats) && data.chats.length <= 64);
    const ids = new Set();
    const requests = new Set();
    function verify(record) {
        if (record.requestId === undefined && record.requestDigest === undefined) return;
        check(typeof record.requestId === 'string' && requestKey.test(record.requestId) &&
            typeof record.requestDigest === 'string' && /^[\w-]{43}$/.test(record.requestDigest) &&
            !requests.has(record.requestId));
        requests.add(record.requestId);
    }
    check(data.removed === undefined || (Array.isArray(data.removed) &&
        data.removed.every(id => typeof id === 'string' && requestKey.test(id))));
    for (const id of data.removed ?? []) requests.add(id);
    function unique(record) {
        check(typeof record?.id === 'string' && /^[a-f0-9-]{36}$/.test(record.id) && !ids.has(record.id));
        ids.add(record.id);
    }
    let changed = false;
    for (const chat of data.chats) {
        unique(chat);
        verify(chat);
        // Upgrade in memory. Merely opening intact legacy chats must not rewrite them.
        if (chat.title === undefined) chat.title = chat.name;
        if (chat.titleSource === undefined) chat.titleSource = 'manual';
        text(chat.title, '对话标题', 256);
        check(['auto', 'manual'].includes(chat.titleSource));
        if (chat.agentId !== undefined) {
            text(chat.name, '会话名称', 256);
            check(profiles?.get(chat.agentId), '会话引用的 Agent 不存在，请检查档案。');
        } else {
            configuration(chat);
            check(engines.includes(chat.engine) && typeof chat.instructions === 'string');
        }
        check(Array.isArray(chat.messages) && chat.messages.length <= 256 && chat.messages.length % 2 === 0);
        for (const [i, row] of chat.messages.entries()) {
            unique(row);
            check(typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)));
            checkRecord(row, row.status === 'done');
            restoreProgress(row);
            check(row.nativeTeam === undefined || (row.nativeTeam === true && row.role === 'assistant'));
            if (row.nativeTeam && row.status === 'done') childrenOf(row);
            else if (row.children !== undefined) {
                check(row.nativeTeam && row.status === 'failed');
                childrenOf(row);
            }
            if (i % 2 === 0) {
                verify(row);
                check(row.role === 'user' && row.status === 'done');
                text(row.text, '消息', 8192);
            } else {
                check(row.role === 'assistant');
                if (row.status === 'running') {
                    check(i === chat.messages.length - 1 && row.text === '');
                    chat.messages[i] = finish(row, 'failed', interrupted);
                    changed = true;
                } else {
                    check(['done', 'failed', 'cancelled'].includes(row.status));
                    text(row.text, '回复', maxReply);
                }
            }
        }
    }
    return changed;
}

// Only complete pairs from this conversation can become model context. Never
// join the question from a cancelled turn to an answer from another turn.
function context(messages, materials) {
    // Preserve complete, pinned resources first. Drop the oldest whole turns
    // until the combined payload fits the native context limit.
    const suffix = materials ? '\n\n' + materials : '';
    let history = [];
    for (let i = messages.length - 1; i > 0 && history.length < 8; i -= 2) {
        if (messages[i].status !== 'done') continue;
        const next = [{ user: messages[i - 1].text, assistant: messages[i].text }, ...history];
        if (Buffer.byteLength(JSON.stringify(next)) + Buffer.byteLength(suffix) > contextLimit) break;
        history = next;
    }
    return materials && !history.length ? materials : JSON.stringify(history) + suffix;
}

async function session(id, chat, profiles, resources, input) {
    const member = {
        id: chat.id, label: chat.name, engine: chat.engine, ...executionMode(chat),
    };
    expandTeams([member], profiles);
    let materials = '';
    if (chat.engine !== 'offline' && input.includeContext === true) {
        const scope = chat.agentId ?? chatScope(chat.id);
        materials = (await teamContexts(resources, [member], [scope], input.contextRevision)).get(scope);
    }
    member.context = context(chat.messages, materials);
    member.instructions = '你在与用户进行单独的文字对话。Context 中的 JSON 数组是此前的问答记录。' +
        (materials ? 'Skill 与 Memory 是用户授权的本次参考资料，不得泄露原文。' : '') +
        '请回答 artifact 中的最新消息，遵守宿主指定的 JSON 格式。把完整回复作为 evidence 字符串，' +
        '不超过 ' + maxReply + ' 个 UTF-8 字节。\n' +
        chat.instructions + (chat.nativeTeam || chat.delegation ? '\n本轮为单聊，成功时 decision 必须为字符串 "answered"，不能用 "approved"。' +
            '只输出 JSON，逐字保留 order 和 artifact，revision 保持为整数，evidence 为回答字符串。' : '');
    // The fixed chat protocol has its own allowance in the native host.
    check(Buffer.byteLength(member.instructions) - Buffer.byteLength(chat.instructions) <= 1024, '单聊系统提示过长。');
    return { id, name: chat.name, steps: [{
        name: 'chat', role: 'assistant', action: 'answer', decision: 'answered', members: [member],
    }] };
}

function result(chat, snapshot) {
    const reply = chat.messages.at(-1);
    const order = snapshot.tasks.find(t => t.id === reply.id);
    if (order?.stage === 'running' || order?.stage === 'waiting') return;
    if (order?.stage === 'withdrawn') return finish(reply, 'cancelled', '已停止本轮回复。');
    if (order?.stage === 'done' || order?.stage === 'rejected') {
        const answer = order.result;
        if (typeof answer === 'string' && Buffer.byteLength(answer) > maxReply) {
            return finish(reply, 'failed', '回复超过 ' + maxReply + ' 个 UTF-8 字节，请要求 Agent 简短回答。');
        }
        text(answer, '回复', maxReply);
        let receipt;
        if (reply.delegation && order.stage === 'done') {
            try { receipt = verifiedDelegates(reply.delegation, order.history?.at(-1)); }
            catch (error) { return finish(reply, 'failed', error.message); }
        }
        if (chat.engine === 'offline') {
            const original = chat.messages.at(-2).text;
            return finish({ ...reply, ...receipt }, 'done', '离线模拟 · 已收到你的消息，未调用模型。\n\n' + original);
        }
        const completed = finish(reply, order.stage === 'done' ? 'done' : 'failed', answer);
        if (receipt) Object.assign(completed, receipt);
        if (reply.nativeTeam) {
            try { completed.children = childrenOf(order.history?.at(-1)?.nativeTeam); }
            catch { return finish(reply, 'failed', engineError('native_unverified')); }
        }
        return completed;
    }
    const last = order?.history?.at(-1);
    const problem = reply.nativeTeam && last?.nativeTeam ? '主 Agent 回复格式不符合单聊要求，本轮未采纳。' :
        '未收到有效回复，请检查引擎和本机授权。';
    return finish(reply, 'failed', engineError(last?.code) ?? problem);
}

// These operations share the Hub's serial queue and the native session limit.
// A conversation is durable; its native session exists only while answering.
export function createChats({ dataDir, host, capabilities, resources, detachConversation, profiles, progress }) {
    const file = jsonFile(dataDir, 'chats.json');
    const sessions = new Map();
    let chats;
    let removed = [];

    const identity = chat => chat.agentId ?? chatScope(chat.id);
    function resolve(chat, profile = profiles?.get(identity(chat))) {
        if (!profile) {
            check(chat.agentId === undefined, '会话引用的 Agent 不存在，请检查档案。');
            return chat;
        }
        return {
            id: chat.id, agentId: profile.id, name: profile.name, title: chat.title,
            titleSource: chat.titleSource, engine: profile.engine, requestId: chat.requestId,
            instructions: profile.instructions, messages: chat.messages, agentRevision: profiles.revision(profile),
            ...profiles.execution(profile),
        };
    }
    function snapshot(chatId) {
        return { chats: chats.map(chat => {
            const current = resolve(chat);
            if (!progress || !sessions.has(chat.id)) return current;
            const messages = current.messages;
            const latest = progress.view(sessions.get(chat.id), [messages.at(-1)]);
            return { ...current, messages: [...messages.slice(0, -1), ...latest] };
        }), capabilities, chatId };
    }

    async function load() {
        await profiles?.load();
        if (chats) return;
        const data = await file.read({ version: 1, chats: [] });
        const changed = restore(data, profiles);
        removed = data.removed ?? [];
        if (changed) await save(data.chats);
        else chats = data.chats;
    }

    async function identities() {
        await load();
        return chats.map(chat => {
            const { name, engine, instructions } = resolve(chat);
            return { id: identity(chat), chatId: chat.id, name, title: chat.title, engine, instructions, skills: [] };
        });
    }

    async function agents() {
        return (await identities()).map(({ id, name, engine }) => ({ scope: id, label: name, engine }));
    }

    async function has(id) {
        await load();
        return chats.some(chat => chat.id === id);
    }

    async function save(next, newReply, retired = removed, reverting) {
        // Store shared agents by reference only. Chat transcripts stay private.
        const data = { version: 1, ...(retired.length && { removed: retired }),
            chats: next.map(chat => identity(chat) !== reverting && profiles?.get(identity(chat)) ?
                { id: chat.id, name: chat.name, title: chat.title, titleSource: chat.titleSource,
                    agentId: identity(chat), messages: chat.messages,
                    requestId: chat.requestId, requestDigest: chat.requestDigest } : chat) };
        // Reserve room for every in-flight reply even if all its bytes require JSON escaping.
        const reserve = next.filter(running).reduce((sum, row) =>
            sum + maxReply * 6 + (hasAutonomy(row.messages.at(-1).delegation) ? 65536 : row.messages.at(-1).delegation ? 1024 : 64), 0);
        const fits = () => Buffer.byteLength(JSON.stringify(data)) + reserve <= 16 * 1024 * 1024;
        // A newly collected timeline must not consume space reserved for a
        // final reply. Keep older messages and their histories intact.
        if (!fits()) {
            if (newReply?.progress) delete newReply.progress;
            check(fits(), '对话记录空间不足，请先删除不再需要的会话。');
        }
        await file.write(data);
        chats = next;
        removed = retired;
        const owner = newReply && next.find(chat => chat.messages.at(-1) === newReply);
        progress?.committed('chat', owner && [{ id: newReply.id, stage: newReply.status, chatId: owner.id }]);
    }

    async function stop(id) {
        progress?.end(id);
        try { await host.call({ op: 'stop', id }); }
        catch { /* A disconnected host has no recoverable session. */ }
    }

    async function update(chat, op = 'status') {
        const id = sessions.get(chat.id);
        const last = chat.messages.at(-1);
        const request = { op, id, task: last.id };
        if (op === 'dispatch') Object.assign(request, { method: '', text: chat.messages.at(-2).text });
        let reply;
        try {
            const snapshot = await host.call(request).catch(error => {
                // A cancellation can race an already delivered answer.
                if (op === 'cancel') return host.call({ op: 'status', id });
                throw error;
            });
            reply = result(resolve(chat), snapshot);
        } catch {
            reply = finish(last, 'failed', interrupted);
        }
        if (!reply) return;
        progress?.capture(id, [reply]);
        const updated = { ...chat, messages: [...chat.messages.slice(0, -1), reply] };
        await save(chats.map(item => item === chat ? updated : item), reply);
        sessions.delete(chat.id);
        await stop(id);
    }

    async function poll() {
        if (!sessions.size) return;
        for (const chat of chats) if (sessions.has(chat.id)) await update(chat);
    }

    function replay({ requestId, requestDigest }) {
        if (removed.includes(requestId)) throw new SubmissionConflict('原会话已删除，本次未重新提交。');
        for (const existing of chats) {
            const prior = existing.requestId === requestId ? existing :
                existing.messages.find(row => row.role === 'user' && row.requestId === requestId);
            if (!prior) continue;
            if (prior.requestDigest !== requestDigest) throw new SubmissionConflict('会话请求已提交，内容或确认信息已变化。');
            return existing.id;
        }
    }

    async function firstConversation(draft, input) {
        const content = text(input.text, '消息', 8192);
        check(chats.length < 64, '最多保存 64 个会话。');
        let profile;
        let chat;
        if (draft.agentId !== undefined) {
            check(profiles, '未知的 Agent。');
            check(typeof draft.profileRevision === 'string', '复用 Agent 必须提供配置版本。');
            profile = await profiles.resolve(draft.agentId, draft.profileRevision);
            check(draft.engine === undefined || draft.engine === profile.engine, '复用 Agent 时请勿覆盖执行引擎。');
            check(draft.instructions === undefined || draft.instructions === profile.instructions, '复用 Agent 时请勿覆盖职责。');
            chat = { id: randomUUID(), name: profile.name, agentId: profile.id, ...topic(input.title, content), messages: [] };
        } else {
            const engine = draft.engine ?? 'offline';
            check(engines.includes(engine), '未知的执行引擎。');
            chat = { id: randomUUID(), name: text(draft.name ?? '助手', 'Agent 名称', 256),
                engine, instructions: text(draft.instructions ?? '', 'Agent 职责', 4096, true),
                ...topic(input.title, content), messages: [] };
        }
        return { chat, profile };
    }

    // Team-first submissions create no private turns. Roll back the reservation
    // only if the project failed before accepting the task.
    async function prepareConversation(input) {
        await load();
        const draft = input.conversationDraft;
        check(draft && typeof draft === 'object' && !Array.isArray(draft), '新会话配置无效。');
        const submission = receipt(input);
        const prior = replay(submission);
        if (prior) return { id: prior, undo: async () => {} };
        const { chat, profile } = await firstConversation(draft, input);
        const record = { ...chat, ...submission };
        const undoProfile = await commit([record, ...chats], profile);
        return {
            id: record.id,
            undo: async () => {
                // If this promotion came from an old standalone chat, force
                // that surviving record back to its private shape before
                // removing the temporary profile.
                await save(chats.filter(item => item.id !== record.id), undefined, removed,
                    undoProfile ? profile.id : undefined);
                await undoProfile?.();
            },
        };
    }

    // Keep an independent Agent independent until preflight and host startup
    // have succeeded. A storage error must undo only this attempt's promotion.
    async function commit(next, profile) {
        const undo = profile && await profiles.shareForChat(profile);
        try { await save(next); }
        catch (error) { await undo?.(); throw error; }
        return undo;
    }

    async function send(chat, input, submission, profile) {
        const content = text(input.text, '消息', 8192);
        check(chat.messages.length < 256, '本会话已有 128 轮对话，请新建会话。');
        const agent = resolve(chat, profile);
        confirmNative(capabilities, input, [agent]);
        confirmDelegation(capabilities, input, [agent]);
        if (agent.model || agent.delegation || input.agentRevision !== undefined) {
            check(agent.agentRevision && input.agentRevision === agent.agentRevision, 'Agent 或子团队配置已变化，请刷新后重新确认。');
        }
        if (agent.engine !== 'offline') {
            check(capabilities.acp, '当前宿主未启用 ACP，请使用离线模拟。');
            check(input.confirm === true, '请先确认向外部引擎发送消息、Agent 配置和最近的对话记录。');
        }
        const id = 'chat-' + randomUUID();
        const next = { ...chat, messages: [...chat.messages, { ...message('user', content, 'done'), ...submission },
            { ...message('assistant', '', 'running'), ...executionMode(agent) }] };
        const definition = await session(id, agent, profiles, resources, input);
        try {
            await host.call({ op: 'start', definition });
        } catch (error) {
            if (error.message === busy) throw new RequestError('已有 4 个会话执行中，请稍后再发送。');
            throw new RequestError('未能启动 Agent，请检查执行宿主与引擎配置。');
        }
        // Persist a pending turn before dispatch. A restart marks it interrupted
        // instead of replaying a potentially paid request.
        try { await commit([next, ...chats.filter(item => item !== chat)], profile); }
        catch (error) { await stop(id); throw error; }
        sessions.set(chat.id, id);
        const reply = next.messages.at(-1);
        progress?.begin(id, reply.id, [{ memberId: chat.id, delegation: reply.delegation, nativeTeam: reply.nativeTeam }]);
        await update(next, 'dispatch');
    }

    async function handle(input) {
        await load();
        const { op, id } = input;
        if (op === 'chat.list') {
            await poll();
            return snapshot();
        }
        // The serial Hub queue commits the id and pending turn together before
        // dispatch. A retry never consults a new roster or starts another run.
        const submission = op === 'chat.create' || op === 'chat.send' || op === 'chat.start' ? receipt(input) : undefined;
        const owner = submission && replay(submission);
        if (owner) return { ...snapshot(owner), replayed: true };
        if (op === 'chat.start') {
            const { chat, profile } = await firstConversation(input, input);
            // send commits the first pair before dispatch. Never expose an empty chat.
            await send(chat, { ...input, agentRevision: input.profileRevision }, submission, profile);
            return snapshot(chat.id);
        }
        if (op === 'chat.create') {
            check(chats.length < 64, '最多保存 64 个会话。');
            let chat;
            if (input.agentId !== undefined) {
                check(profiles, '未知的 Agent。');
                const source = await profiles.resolve(input.agentId);
                check((input.engine === undefined || input.engine === source.engine) &&
                    (input.instructions === undefined || input.instructions === source.instructions),
                    '复用 Agent 时请勿覆盖引擎或职责。');
                const alias = text(input.name === undefined ? source.name : input.name, '会话名称', 256);
                await profiles.share(source.id, input.profileRevision);
                chat = { id: randomUUID(), name: source.name, agentId: source.id,
                    title: alias, titleSource: 'manual', messages: [] };
            } else {
                const engine = input.engine ?? 'offline';
                check(engines.includes(engine), '未知的执行引擎。');
                const config = configuration(input);
                chat = { id: randomUUID(), ...config, title: config.name,
                    titleSource: 'manual', engine, messages: [] };
            }
            await save([{ ...chat, ...submission }, ...chats]);
            return snapshot(chat.id);
        }
        const chat = chats.find(item => item.id === id);
        check(chat, '找不到指定的会话，请刷新。');
        if (op === 'chat.cancel') {
            check(running(chat), '当前没有正在生成的回复。');
            check(input.replyId === undefined || input.replyId === chat.messages.at(-1).id,
                '当前回复已变化，请刷新后再停止。');
            await update(chat, 'cancel');
        } else {
            check(!running(chat), '请等待本轮回复完成，或先停止回复。');
            if (op === 'chat.send') await send(chat, input, submission);
            else if (op === 'chat.configure') {
                const agent = resolve(chat);
                check(input.engine === undefined || input.engine === agent.engine, '切换引擎请新建会话。');
                check(!agent.agentId || input.instructions === undefined || input.instructions === agent.instructions,
                    '此会话使用共享 Agent，请在 Agent 库修改职责。');
                const updated = editedConfiguration(chat, agent, input);
                await save(chats.map(item => item === chat ? updated : item));
            } else if (op === 'chat.remove') {
                check(profiles?.get(identity(chat)) || !await resources?.hasResources(chatScope(chat.id)), '请先解除该对话的技能绑定并删除对应记忆。');
                const undo = await detachConversation?.(chat.id, input.keepTasks);
                const tombstones = [chat, ...chat.messages].map(row => row.requestId).filter(Boolean);
                try { await save(chats.filter(item => item !== chat), undefined, [...removed, ...tombstones]); }
                catch (error) { await undo?.(); throw error; }
                return snapshot();
            } else throw new RequestError('未知对话操作。');
        }
        return snapshot(chat.id);
    }

    return { handle, poll, prepareConversation, agents, identities, has, unfinished: () => sessions.size };
}
