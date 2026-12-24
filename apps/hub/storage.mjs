import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export const projectBytes = 16 * 1024 * 1024;
const limits = new Map([
    ['resources.json', 1024 * 1024],
    ['projects.json', projectBytes],
    ['project-recovery.json', projectBytes + 1024],
    ['agents.json', 16 * 1024 * 1024],
    ['chats.json', 16 * 1024 * 1024],
    ['teams.json', 64 * 256 * 1024],
]);

export class ResourceError extends Error {}
export function requireValid(valid, message) {
    if (!valid) throw new ResourceError(message);
}

async function inspect(file) {
    try {
        return await lstat(file, { bigint: true });
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

// Check every component before creating directories. In particular, recursive mkdir would follow a junction.
export async function directory(target, create = false) {
    let current = path.parse(target).root;
    for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let info = await inspect(current);
        if (!info && create) {
            try {
                await mkdir(current, { mode: 0o700 });
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
            }
            info = await inspect(current);
        }
        if (!info) return false;
        requireValid(info.isDirectory() && !info.isSymbolicLink(), 'Unsafe resource directory');
    }
    return true;
}

// Only regular, single-link files are allowed. Bound the actual read even if a writer grows the file.
async function checkFile(file, limit) {
    const info = await inspect(file);
    if (!info) return null;
    requireValid(info.isFile() && info.nlink === 1n && info.size <= limit &&
        !path.relative(file, await realpath(file)), 'Unsafe or oversized resource file');
    return info;
}

export async function readBounded(file, limit) {
    const info = await checkFile(file, limit);
    if (!info) return null;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const actual = await handle.stat({ bigint: true });
        requireValid(actual.isFile() && actual.dev === info.dev && actual.ino === info.ino && actual.nlink === 1n,
            'Resource file changed while opening');
        const buffer = Buffer.allocUnsafe(Number(info.size) + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        requireValid(offset === Number(info.size), 'Resource file changed while reading');
        return buffer.subarray(0, offset);
    } finally {
        await handle.close();
    }
}

async function replaceFile(dataDir, file, value) {
    const temp = path.join(dataDir, randomUUID() + '.tmp');
    const handle = await open(temp, 'wx', 0o600);
    try {
        try {
            await handle.writeFile(value);
        } finally {
            await handle.close();
        }
        await rename(temp, file);
    } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
    }
}

// Avoid returning OS paths or excerpts of invalid JSON through the API.
export function resourceError(error) {
    if (error instanceof ResourceError) throw error;
    throw new ResourceError('Unable to access Hub resources');
}

export function jsonFile(dataDir, name) {
    const limit = limits.get(name);
    requireValid(path.isAbsolute(dataDir) && limit, 'Invalid Hub storage target');
    dataDir = path.normalize(dataDir);
    const file = path.join(dataDir, name);
    return {
        async read(fallback) {
            try {
                if (!await directory(dataDir)) return fallback;
                const bytes = await readBounded(file, limit);
                if (!bytes) return fallback;
                return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            } catch (error) {
                resourceError(error);
            }
        },
        async remove() {
            if (await directory(dataDir) && await checkFile(file, limit)) await unlink(file);
        },
        async write(data) {
            try {
                const value = JSON.stringify(data);
                requireValid(Buffer.byteLength(value) <= limit, 'Resource capacity reached');
                await directory(dataDir, true);
                await checkFile(file, limit);
                await replaceFile(dataDir, file, value);
            } catch (error) {
                resourceError(error);
            }
        },
    };
}
