import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { RequestError } from './native.mjs';

const DEFAULT_TIMEOUT_MS = 1000;
const MAX_OUTPUT_BYTES = 16384;

function check(ok, message) {
    if (!ok) throw new RequestError(message);
}

// Built-in trusted deterministic verifiers + isolated pure-compute JS sandbox.
// Planners may only reference registered verifier IDs and versions; model-supplied
// shell commands, paths, or env vars are never executed.
export function createVerifierRegistry() {
    const registry = new Map();

    // Built-in deterministic schema/field check
    registry.set('schema-fields@1', {
        id: 'schema-fields',
        version: '1',
        kind: 'builtin',
        run({ payload, requiredFields = [] }) {
            let obj;
            try { obj = typeof payload === 'string' ? JSON.parse(payload) : payload; }
            catch {
                return { status: 'failed', publicFailures: ['交付物不是合法的 JSON 对象'] };
            }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
                return { status: 'failed', publicFailures: ['交付物必须为 JSON 对象'] };
            }
            const missing = requiredFields.filter(f => !Object.hasOwn(obj, f));
            if (missing.length) {
                return { status: 'failed', publicFailures: ['缺少必填字段: ' + missing.join(', ')] };
            }
            const invalid = requiredFields.filter(f => obj[f] == null ||
                (f === 'amount' && !Number.isFinite(obj[f])) ||
                (['currency','coverRef'].includes(f) && (typeof obj[f] !== 'string' || !obj[f].trim())));
            if (invalid.length) return { status: 'failed', publicFailures: ['字段类型或内容无效 ' + invalid.join(', ')] };
            return { status: 'passed', publicFailures: [] };
        },
    });

    // Built-in consistency verifier (e.g. monthly-report-consistency@1)
    registry.set('monthly-report-consistency@1', {
        id: 'monthly-report-consistency',
        version: '1',
        kind: 'builtin',
        run({ payload, upstream = {} }) {
            let obj;
            try { obj = typeof payload === 'string' ? JSON.parse(payload) : payload; }
            catch { return { status: 'failed', publicFailures: ['报告不是有效 JSON'] }; }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
                !['amount','currency','coverRef'].some(k => Object.hasOwn(upstream, k)))
                return { status: 'failed', publicFailures: ['缺少可核对的上游金额、币种或封面'] };
            const failures = [];
            if (upstream.amount !== undefined && obj.amount !== upstream.amount) {
                failures.push('报告金额与上游不一致');
            }
            if (upstream.currency !== undefined && obj.currency !== upstream.currency) {
                failures.push('报告币种与上游不一致');
            }
            if (upstream.coverRef !== undefined && obj.coverRef !== upstream.coverRef) {
                failures.push('封面引用与上游不一致');
            }
            return { status: failures.length ? 'failed' : 'passed', publicFailures: failures };
        },
    });

    function register({ id, version = '1', source, timeoutMs = DEFAULT_TIMEOUT_MS, blindCases = [], projectIds = [] }) {
        check(typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id), '验收器标识无效。');
        check(typeof version === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(version), '验收器版本无效。');
        check(typeof source === 'string' && source.trim().length > 0 && Buffer.byteLength(source, 'utf8') <= 65536,
            '纯计算验收器代码无效或过长。');
        const key = id + '@' + version;
        check(!registry.has(key) && id !== 'human' && Number.isFinite(timeoutMs), '验收器版本已注册或配置无效。');
        check(Array.isArray(projectIds) && projectIds.every(id => typeof id === 'string' && id.length) &&
            Array.isArray(blindCases) && blindCases.length <= 32 && blindCases.every(b => typeof b?.expectPass === 'boolean'),
            '验收器项目授权或盲测集无效。');
        const hash = createHash('sha256').update(JSON.stringify([id, version, source, timeoutMs, blindCases])).digest('hex');
        registry.set(key, {
            id,
            version,
            kind: 'sandbox',
            hash,
            timeoutMs: Math.min(Math.max(timeoutMs, 50), 5000),
            source,
            projectIds: [...projectIds],
            blindCases: structuredClone(blindCases),
        });
        return { id, version, hash };
    }

    function lookup(id, version = '1') {
        if (!id) return null;
        return registry.get(id + '@' + version) ?? null;
    }

    function runSandbox(entry, data) {
        return new Promise(resolve => {
            const error = message => resolve({ status: 'error', error: message, publicFailures: [] });
            const worker = fileURLToPath(new URL('./verification-process.mjs', import.meta.url));
            const child = spawn(process.env.MARIANA_NODE || process.execPath, [
                '--permission', '--allow-fs-read=' + worker, '--max-old-space-size=32', '--stack-size=512',
                '--disable-proto=throw', worker,
            ], { windowsHide: true, env: { SystemRoot: process.env.SystemRoot ?? '' }, stdio: ['pipe', 'pipe', 'ignore'] });
            let output = '', expired = false, ready = false;
            const kill = () => { expired = true; child.kill(); };
            // Cold Node startup can exceed the rule's runtime under load.
            // Keep startup separately bounded and start the execution clock
            // only once the process is ready to receive its input.
            let timer = setTimeout(kill, 6000);
            child.stdin.on('error', () => {});
            child.stdout.setEncoding('utf8').on('data', chunk => {
                output += chunk;
                if (!ready && output.startsWith('ready\n')) {
                    ready = true;
                    output = output.slice(6);
                    clearTimeout(timer);
                    timer = setTimeout(kill, entry.timeoutMs + 500);
                    child.stdin.end(JSON.stringify({ source: entry.source, data, timeoutMs: Math.floor(entry.timeoutMs) }));
                }
                if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) child.kill();
            });
            child.on('error', () => { clearTimeout(timer); error('无法启动隔离验收进程'); });
            child.on('close', code => {
                clearTimeout(timer);
                if (expired || code === 3) return error('验收器执行超时');
                if (code !== 0) return error('验收器运行异常或超过资源上限');
                try {
                    const parsed = JSON.parse(output);
                    if (typeof parsed?.passed !== 'boolean') return error('验收器输出无效');
                    resolve({ status: parsed.passed ? 'passed' : 'failed',
                        publicFailures: Array.isArray(parsed.publicFailures)
                            ? parsed.publicFailures.filter(s => typeof s === 'string').slice(0,16) : [] });
                } catch { error('验收器输出无效'); }
            });
        });
    }

    async function execute({ id, version = '1', payload, upstream = {}, requiredFields = [] }) {
        const entry = lookup(id, version);
        if (!entry) {
            return { status: 'error', error: '未注册的验收器: ' + id + '@' + version, publicFailures: [] };
        }
        const started = Date.now();
        let outcome;
        if (entry.kind === 'builtin') {
            try {
                outcome = entry.run({ payload, upstream, requiredFields });
            } catch {
                outcome = { status: 'error', error: '内置验收器执行异常', publicFailures: [] };
            }
        } else {
            outcome = await runSandbox(entry, { payload, upstream, requiredFields });
            // Run optional blind cases without ever leaking blind inputs or expected values in publicFailures.
            if (outcome.status === 'passed' && entry.blindCases.length) {
                for (const blind of entry.blindCases) {
                    const blindRes = await runSandbox(entry, {
                        payload: blind.payload ?? payload,
                        upstream: blind.upstream ?? {},
                        requiredFields,
                    });
                    if (blindRes.status === 'error') {
                        outcome = { status: 'error', error: blindRes.error, publicFailures: [] };
                        break;
                    }
                    if ((blindRes.status === 'passed') !== Boolean(blind.expectPass)) {
                        outcome = { status: 'failed', publicFailures: ['未通过盲测集核验（细节保留在验收侧）'] };
                        break;
                    }
                }
            }
        }
        return {
            verifierId: entry.id,
            verifierVersion: entry.version,
            status: outcome.status, // 'passed' | 'failed' | 'error'
            publicFailures: outcome.publicFailures ?? [],
            ...(outcome.error && { error: outcome.error }),
            durationMs: Date.now() - started,
            verifiedAt: new Date().toISOString(),
        };
    }

    // Registry installation is a trusted host operation. A project or a
    // planner can select a permitted version, never install executable code.
    function forProject(projectId) {
        function permitted(id, version) {
            const entry = lookup(id, version);
            if (!entry || (entry.kind !== 'builtin' && !entry.projectIds.includes(projectId))) return null;
            const { kind, hash } = entry;
            return { kind, hash, runs: 1 + (entry.blindCases?.length ?? 0) };
        }
        return {
            lookup: permitted,
            async execute(input) {
                const entry = permitted(input.id, input.version);
                if (!entry || (entry.hash && input.hash !== entry.hash))
                    return { status: 'error', error: '验收器版本或授权已改变。', publicFailures: [] };
                return execute(input);
            },
        };
    }
    return { register, lookup, execute, forProject };
}
