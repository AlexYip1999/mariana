import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';

export class RequestError extends Error {}

// Only translate codes explicitly matched by the native host. Neither raw
// adapter errors nor model responses belong in a service diagnostic.
const engineErrors = new Map([
    ['assignment_invalid', '主管派工方案无效，未按该方案派工。请检查目标和成员能力。'],
    ['review_invalid', '主管未返回有效的复审决定，未采纳本次交付。'],
    ['rework_limit', '退回重做后仍未通过复审，已停止。请调整目标或反馈后重新发起。'],
    ['dispatch_report', '子任务报告为空或超出长度限制，无法继续汇总。'],
    ['native_unavailable', '未找到原生协作入口，请检查本机终端路径、版本和安装配置。'],
    ['native_unverified', '未能核实两个子 Agent 均已完成，本次结果未采纳。'],
    ['native_limit', '原生协作超过允许的子任务数量或输出限制。'],
    ['native_failed', '原生协作未完成，请检查终端版本、模型与授权。'],
    ['agreement_required', 'CodeMaker Hub 要求账号本人确认第三方模型使用协议。请在通知中心查看，确认后再重试。'],
    ['authentication_required', '执行引擎要求登录，请在对应终端完成登录后重试。'],
    ['model_unavailable', '执行引擎未提供所配置的模型，请检查 Hub 的模型设置。'],
    ['engine_error', '模型服务未能处理请求，请检查账号的模型权限、额度和连接。'],
    ['adapter_unavailable', '未找到 ACP 适配器，请检查安装目录和 MARIANA_ACP_ROOT。'],
    ['session/new_failed', '无法创建对话，请检查对应终端的登录、默认模型和服务授权。'],
    ['session/prompt_failed', '引擎未能处理本轮请求，请检查终端的模型权限和网络连接。'],
    ['tools_disallowed', '本次文本对话不允许使用工具，请改用仅需文字回答的任务。'],
    ['input_limit', '本次发送的任务、职责、资料或前置交付合计超出执行上限，请精简上下文、减少前置依赖或缩小单步范围后重试。'],
    ['planner_protocol', '助理未按约定格式返回派工方案，未启动执行。请检查助理模型或调整任务后重新拟单。'],
]);
export const engineError = code => engineErrors.get(code);

// Only a trusted host side channel may certify delegation. Never parse a
// "children" field out of answer text or of a planner-generated work order.
export function nativeMode(source) {
    return source?.nativeTeam === true ? { nativeTeam: true } : {};
}
export function confirmNative(capabilities, input, targets) {
    if (!targets.some(target => target.nativeTeam === true)) {
        if (input.confirmNativeTeam === true) throw new RequestError('原生协作设置已变化，请刷新后再确认。');
        return;
    }
    if (!capabilities.nativeTeam || !capabilities.acp) throw new RequestError('请升级或启用支持原生协作的执行宿主。');
    if (input.confirmNativeTeam !== true) throw new RequestError('请确认启动原生子 Agent 及额外模型费用。');
}
export function childrenOf(receipt) {
    const ids = receipt?.children;
    if (!Array.isArray(ids) || ids.length !== 2 || new Set(ids).size !== 2 ||
        !ids.every(id => typeof id === 'string' && /^[0-9a-f]{12}$/.test(id))) {
        throw new RequestError(engineError('native_unverified'));
    }
    return [...ids];
}

// Requests have exactly one ordered reply. Opt-in progress frames can arrive
// while idle or between a request and its reply, including during batch.start.
// Losing the stream invalidates all sessions; never retry a dispatch automatically.
export function openHost(executable) {
    if (!path.isAbsolute(executable)) throw new Error('MARIANA_HUB_HOST must be an absolute path');
    // Disclose explicitly selected model IDs for paid delegations. Do not
    // inspect CLI credentials, base URLs, paths or account defaults.
    const nativeModels = Object.fromEntries(Object.entries({
        codex: process.env.MARIANA_NATIVE_CODEX_MODEL ?? process.env.MARIANA_CODEX_MODEL,
        'claude-code': process.env.MARIANA_NATIVE_CLAUDE_MODEL || process.env.MARIANA_CLAUDE_MODEL,
        dsh: process.env.MARIANA_DSH_MODEL,
    }).filter(([, value]) => value && /^[a-z0-9][a-z0-9._:/+\[\]-]{0,127}$/i.test(value)));
    const child = spawn(executable, [], {
        env: { ...process.env, MARIANA_NODE: process.env.MARIANA_NODE || process.execPath, MARIANA_HUB_PROGRESS: '1' },
        stdio: ['pipe', 'pipe', 'inherit'], shell: false, windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let pending;
    let progress;
    let disconnected;
    let failed = false;
    function fail() {
        if (failed) return;
        failed = true;
        if (pending) {
            clearTimeout(pending.timer);
            pending.reject(new RequestError('执行宿主已断开，请重启 Hub。'));
            pending = undefined;
        }
        if (child.exitCode === null) child.kill();
        disconnected?.();
    }
    child.on('error', fail);
    child.stdin.on('error', fail);
    lines.on('error', fail).on('close', fail);
    lines.on('line', line => {
        let value;
        try { value = JSON.parse(line); } catch { return fail(); }
        if (value?.progress && Object.keys(value).length === 1) {
            try { progress?.(value.progress); } catch { /* Observers cannot fail an engine request. */ }
            return;
        }
        if (!pending || typeof value?.ok !== 'boolean') return fail();
        clearTimeout(pending.timer);
        if (value.ok && pending.op === 'capabilities' && value.data?.nativeTeam && Object.keys(nativeModels).length) {
            pending.resolve({ ...value.data, nativeModels });
        } else if (value.ok) pending.resolve(value.data);
        else pending.reject(new RequestError(value.error));
        pending = undefined;
    });
    return {
        isAlive: () => !failed && child.exitCode === null && child.signalCode === null,
        onDisconnect(listener) { disconnected = listener; },
        onProgress(listener) { progress = listener; },
        call(request) {
            if (failed || pending) throw new RequestError('执行宿主不可用，请重启 Hub。');
            const line = JSON.stringify(request);
            if (Buffer.byteLength(line) > 4194304) throw new RequestError('团队配置过大。');
            return new Promise((resolve, reject) => {
                pending = { op: request.op, resolve, reject, timer: setTimeout(fail, 30000) };
                child.stdin.write(line + '\n');
            });
        },
        close() {
            if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
            child.stdin.end();
            const timer = setTimeout(() => child.kill(), 5000);
            timer.unref();
            return new Promise(resolve => child.once('exit', () => {
                clearTimeout(timer);
                resolve();
            }));
        },
    };
}
