import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bridge = path.dirname(fileURLToPath(import.meta.url));
const windows = process.platform === 'win32';
const script = /\.(?:[cm]?js)$/i;

// 只透传基础运行环境和当前引擎自己的配置。宿主其它引擎的密钥、Node 注入选项等不应外泄。
function environment(...specific) {
    const keys = [
        'PATH', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'ProgramFiles', 'ProgramData', 'PATHEXT',
        'USERPROFILE', 'USERNAME', 'HOME', 'HOMEPATH', 'HOMEDRIVE', 'APPDATA', 'LOCALAPPDATA',
        'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', ...specific,
    ];
    return Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]));
}

function absolute(value) {
    // Windows 的 \name 依赖当前盘符，不能充当可信绝对路径。
    return windows ? /^[a-z]:[\\/]/i.test(value) : path.isAbsolute(value);
}

function file(value, label) {
    if (absolute(value) && statSync(value, { throwIfNoEntry: false })?.isFile()) {
        return realpathSync(value);
    }
    throw new Error(label + ' must point to an existing file using an absolute path');
}

function executable(value, label) {
    const target = file(value, label);
    // 旧版 codex-acp 的 Windows 子进程可能经 cmd.exe 展开环境变量。
    if (windows && (!/\.exe$/i.test(target) || /[%!"\r\n]/.test(target))) {
        throw new Error(label + ' must point to a native executable');
    }
    return target;
}

// 以安装目录为信任边界。解析 bin 元数据，跳过 shell、PATH 中的 .cmd 和任务目录的 node_modules。
function packageEntry(name) {
    const root = process.env.MARIANA_ACP_ROOT ?? bridge;
    if (!absolute(root)) throw new Error('MARIANA_ACP_ROOT must be absolute');
    const roots = [root];
    if ((name === '@deepseek-ai/dsh' || name === '@openai/codex') && windows && process.env.APPDATA && absolute(process.env.APPDATA)) {
        roots.push(path.join(process.env.APPDATA, 'npm'));
    }
    for (const base of roots) {
        const dir = path.join(base, 'node_modules', name);
        if (!existsSync(dir)) continue;
        // pnpm 的包目录可能是链接，先解析实际目录再检查入口。
        const location = realpathSync(dir);
        const metadata = JSON.parse(readFileSync(path.join(location, 'package.json'), 'utf8'));
        const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.[name.split('/').at(-1)];
        if (metadata.name === name && typeof bin === 'string' && !path.isAbsolute(bin)) {
            const entry = file(path.join(location, bin), name);
            const relative = path.relative(location, entry);
            if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep) && script.test(entry)) {
                return entry;
            }
        }
        throw new Error('Invalid ACP package entry for ' + name);
    }
    throw new Error('Missing ' + name + ' under MARIANA_ACP_ROOT/node_modules');
}

export function resolveEngine(engine) {
    if (engine === 'dsh') {
        const entry = process.env.MARIANA_DSH_PATH === undefined
            ? packageEntry('@deepseek-ai/dsh')
            : file(process.env.MARIANA_DSH_PATH, 'MARIANA_DSH_PATH');
        const env = environment('DSH_HOME', 'DEEPSEEK_API_KEY');
        env.DSH_PERMISSION_MODE = 'read-only';
        const args = ['--profile', 'acp'];
        return script.test(entry)
            ? { command: process.execPath, args: [entry, ...args], env }
            : { command: executable(entry, 'MARIANA_DSH_PATH'), args, env };
    }
    if (engine === 'codex') {
        const env = environment('CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY');
        if (process.env.MARIANA_CODEX_PATH !== undefined) {
            env.CODEX_PATH = executable(process.env.MARIANA_CODEX_PATH, 'MARIANA_CODEX_PATH');
        }
        return { command: process.execPath, args: [packageEntry('@agentclientprotocol/codex-acp')], env };
    }
    if (engine === 'claude-code') {
        const env = environment('CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL');
        if (process.env.MARIANA_CLAUDE_PATH !== undefined) {
            env.CLAUDE_CODE_EXECUTABLE = executable(process.env.MARIANA_CLAUDE_PATH, 'MARIANA_CLAUDE_PATH');
        }
        return { command: process.execPath, args: [packageEntry('@agentclientprotocol/claude-agent-acp')], env };
    }
    throw new Error('Unknown ACP engine');
}

// Only service configuration can select an executable. A profile may select
// its model separately, after the bridge has validated the model ID.
export function resolveNative(engine) {
    if (engine === 'dsh') return resolveEngine(engine);
    if (engine === 'codex') {
        const env = environment('CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY');
        return process.env.MARIANA_CODEX_PATH !== undefined
            ? { command: executable(process.env.MARIANA_CODEX_PATH, 'MARIANA_CODEX_PATH'), args: [], env }
            : { command: process.execPath, args: [packageEntry('@openai/codex')], env };
    }
    if (engine === 'claude-code') {
        const env = environment('CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL');
        return { command: executable(process.env.MARIANA_CLAUDE_PATH, 'MARIANA_CLAUDE_PATH'), args: [], env };
    }
    throw new Error('Unsupported engine');
}
