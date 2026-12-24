import { createHash, randomUUID } from 'node:crypto';
import { rm, statfs, writeFile, rename } from 'node:fs/promises';
import { directory, readBounded } from './storage.mjs';
import path from 'node:path';
import { RequestError } from './native.mjs';

export const MAX_ARTIFACT_BYTES = 1048576;        // 1 MiB per artifact
export const MAX_PROJECT_ARTIFACT_BYTES = 268435456; // 256 MiB per project
export const MAX_GLOBAL_ARTIFACT_BYTES = 2147483648; // 2 GiB global
export const WARNING_RATIO = 0.8;
export const ORPHAN_RETENTION_MS = 24 * 60 * 60 * 1000;

function check(ok, message) {
    if (!ok) throw new RequestError(message);
}

const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
const queues = new Map();
const validHash = value => /^[a-f0-9]{64}$/.test(value);

// Independent immutable artifact store separate from the 16 MiB projects.json store.
// Enforces per-artifact (1 MiB), per-project (256 MiB), and global (2 GiB) quotas,
// warning thresholds (80%), scope binding, and 24-hour orphan retention.
export function createArtifactStore({
    dataDir,
    maxArtifactBytes = MAX_ARTIFACT_BYTES,
    maxProjectBytes = MAX_PROJECT_ARTIFACT_BYTES,
    maxGlobalBytes = MAX_GLOBAL_ARTIFACT_BYTES,
    orphanRetentionMs = ORPHAN_RETENTION_MS,
    now = () => Date.now(),
}) {
    const rootDir = path.join(dataDir, 'artifacts');
    const blobsDir = path.join(rootDir, 'blobs');
    const indexPath = path.join(rootDir, 'index.json');
    let index;

    async function load() {
        if (index) return index;
        await directory(blobsDir, true);
        try {
            const raw = await readBounded(indexPath, 64 * 1024 * 1024);
            if (raw === undefined || raw === null) {
                index = { version: 1, blobs: {}, refs: {}, reservations: {} };
                return index;
            }
            const parsed = JSON.parse(raw.toString('utf8'));
            if (parsed?.version === 1 && [parsed.refs, parsed.blobs, parsed.reservations].every(
                map => map && typeof map === 'object' && !Array.isArray(map)) &&
                Object.entries(parsed.blobs).every(([hash, b]) => validHash(hash) && Number.isSafeInteger(b.bytes) && b.bytes >= 0) &&
                Object.entries(parsed.refs).every(([id, ref]) => /^art_[0-9a-f]+$/.test(id) &&
                    [ref.projectId, ref.rootTaskId, ref.planId, ref.nodeId, ref.attemptId].every(safeId) &&
                    validHash(ref.hash) && parsed.blobs[ref.hash]?.bytes === ref.bytes) &&
                Object.entries(parsed.reservations).every(([id, r]) => /^[a-f0-9-]{36}$/.test(id) &&
                    Number.isFinite(r.at) && validHash(r.hash) && safeId(r.projectId) &&
                    [r.bytes, r.projectDelta ?? r.bytes, r.globalDelta ?? r.bytes].every(n => Number.isSafeInteger(n) && n >= 0))) {
                index = parsed;
                return index;
            }
            throw new Error('invalid index');
        } catch {
            throw new RequestError('产物存储索引不可用，已停止写入以保护现有交付。');
        }
    }

    async function persist() {
        const tmp = indexPath + '.' + randomUUID() + '.tmp';
        try {
            const data = JSON.stringify(index);
            check(Buffer.byteLength(data) <= 64 * 1024 * 1024, '产物存储索引容量不足。');
            await writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
            await rename(tmp, indexPath);
        } finally {
            await rm(tmp, { force: true }).catch(() => {});
        }
    }

    function usage(projectId) {
        let globalUsed = 0;
        let projectUsed = 0;
        const countedProjectBlobs = new Set();
        for (const [hash, blob] of Object.entries(index.blobs)) {
            globalUsed += blob.bytes;
        }
        for (const ref of Object.values(index.refs)) {
            if (ref.projectId === projectId && !countedProjectBlobs.has(ref.hash)) {
                countedProjectBlobs.add(ref.hash);
                projectUsed += index.blobs[ref.hash]?.bytes ?? 0;
            }
        }
        for (const res of Object.values(index.reservations)) {
            globalUsed += res.globalDelta ?? res.bytes;
            if (res.projectId === projectId) projectUsed += res.projectDelta ?? res.bytes;
        }
        return {
            projectUsed,
            globalUsed,
            projectLimit: maxProjectBytes,
            globalLimit: maxGlobalBytes,
            projectWarning: projectUsed / maxProjectBytes >= WARNING_RATIO,
            globalWarning: globalUsed / maxGlobalBytes >= WARNING_RATIO,
        };
    }

    async function put({ projectId, rootTaskId, planId, nodeId, attemptId, kind = 'text', content }) {
        await load();
        check(safeId(projectId) && safeId(rootTaskId) && safeId(planId) && safeId(nodeId) && safeId(attemptId),
            '产物作用域标识无效。');
        check(typeof content === 'string' && content.isWellFormed(), '产物内容必须为有效文本。');
        const buf = Buffer.from(content, 'utf8');
        check(buf.length <= maxArtifactBytes, '单产物大小超出上限（' + maxArtifactBytes + ' 字节）。');

        const hash = createHash('sha256').update(buf).digest('hex');
        // Idempotent deduplication for identical attempt + hash
        for (const [refId, existing] of Object.entries(index.refs)) {
            if (existing.projectId === projectId && existing.attemptId === attemptId) {
                check(existing.nodeId === nodeId && existing.rootTaskId === rootTaskId &&
                    existing.planId === planId && existing.hash === hash, '同一执行尝试的产物不可更改。');
                await get(refId, { projectId, rootTaskId, nodeId, planId, attemptId });
                return { artifactRef: refId, hash, bytes: buf.length, ...usage(projectId) };
            }
        }

        let alreadyStored = Boolean(index.blobs[hash]);
        const projectHasBlob = Object.values(index.refs).some(r => r.projectId === projectId && r.hash === hash);
        const pending = Object.entries(index.reservations).find(([, r]) => r.attemptId === attemptId && r.projectId === projectId);
        if (pending) {
            check(pending[1].hash === hash && pending[1].nodeId === nodeId && pending[1].planId === planId &&
                pending[1].rootTaskId === rootTaskId, '待提交产物内容不一致。');
            delete index.reservations[pending[0]];
        }
        let before = usage(projectId);
        let globalDelta = alreadyStored ? 0 : buf.length;
        const projectDelta = projectHasBlob ? 0 : buf.length;

        if (before.projectUsed + projectDelta > maxProjectBytes || before.globalUsed + globalDelta > maxGlobalBytes) {
            await sweep();
            alreadyStored = Boolean(index.blobs[hash]);
            globalDelta = alreadyStored ? 0 : buf.length;
            before = usage(projectId);
        }
        check(before.projectUsed + projectDelta <= maxProjectBytes, '项目产物库配额不足，请清理或导出历史产物。');
        check(before.globalUsed + globalDelta <= maxGlobalBytes, '本机全局产物库配额不足，请清理或导出历史产物。');

        const disk = await statfs(rootDir).catch(() => { throw new RequestError('无法核对本机磁盘可用空间。'); });
        check(disk.bavail * disk.bsize >= globalDelta + Buffer.byteLength(JSON.stringify(index)) + 4096, '本机磁盘可用空间不足。');
        const resId = pending?.[0] ?? randomUUID();
        index.reservations[resId] = { projectId, rootTaskId, planId, nodeId, attemptId, hash, globalDelta, projectDelta,
            bytes: Math.max(globalDelta, projectDelta), at: now() };
        try {
            await persist();
            if (!alreadyStored) {
                const blobFile = path.join(blobsDir, hash);
                const tmp = path.join(blobsDir, resId + '.tmp');
                await writeFile(tmp, buf, { mode: 0o600 });
                await rename(tmp, blobFile);
                index.blobs[hash] = { bytes: buf.length, createdAt: now(), orphanedAt: null };
            } else {
                const existing = await readBounded(path.join(blobsDir, hash), maxArtifactBytes);
                check(existing?.equals(buf), '产物存储内容不一致。');
                index.blobs[hash].orphanedAt = null;
            }
            const refId = 'art_' + randomUUID().replace(/-/g, '').slice(0, 16);
            index.refs[refId] = {
                projectId, rootTaskId, planId, nodeId, attemptId, kind, hash,
                bytes: buf.length, createdAt: now(), archived: false,
            };
            delete index.reservations[resId];
            await persist();
            return { artifactRef: refId, hash, bytes: buf.length, ...usage(projectId) };
        } catch {
            throw new RequestError('产物尚未落盘，请处理本机存储后重试保存。');
        }
    }

    async function get(artifactRef, scope = {}) {
        await load();
        check(safeId(artifactRef), '产物引用格式无效。');
        const meta = index.refs[artifactRef];
        check(meta, '找不到指定的产物引用。');
        check(meta.projectId === scope.projectId && meta.rootTaskId === scope.rootTaskId, '产物引用越权：项目或根任务不匹配。');
        for (const k of ['planId','nodeId','attemptId']) {
            if (scope[k] !== undefined) check(meta[k] === scope[k], '产物引用越权：执行范围不匹配。');
        }
        const blobFile = path.join(blobsDir, meta.hash);
        const content = (await readBounded(blobFile, maxArtifactBytes))?.toString('utf8');
        check(content !== undefined, '产物文件已丢失，请重新核对。');
        const actualHash = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
        check(actualHash === meta.hash, '产物内容校验失败，已阻止复用。');
        return { meta: { ...meta }, content };
    }

    async function releaseProject(projectId) {
        await load();
        const ts = now();
        for (const [refId, ref] of Object.entries(index.refs)) {
            if (ref.projectId === projectId && !ref.archived) {
                delete index.refs[refId];
            }
        }
        markOrphans(ts);
        await persist();
    }

    function markOrphans(ts) {
        const activeHashes = new Set(Object.values(index.refs).map(r => r.hash));
        for (const [hash, blob] of Object.entries(index.blobs)) {
            if (!activeHashes.has(hash)) {
                if (blob.orphanedAt === null) blob.orphanedAt = ts;
            } else {
                blob.orphanedAt = null;
            }
        }
    }

    async function sweep(live) {
        await load();
        const ts = now();
        // Only a complete project snapshot may release unreachable references.
        // Archive pins and blob writes in flight survive a project disappearing.
        if (live) {
            const pinned = new Set(live.refs);
            const attempts = new Set(live.attempts);
            for (const id of pinned) check(Object.hasOwn(index.refs, id), '产物存储索引不完整，已暂停清理。');
            for (const [id, ref] of Object.entries(index.refs)) {
                if (!ref.archived && !pinned.has(id) && !attempts.has(ref.attemptId)) delete index.refs[id];
            }
        }
        markOrphans(ts);
        const removed = [];
        for (const [hash, blob] of Object.entries(index.blobs)) {
            if (blob.orphanedAt !== null && ts - blob.orphanedAt >= orphanRetentionMs) {
                if (Object.values(index.reservations).some(r => r.hash === hash)) continue;
                await rm(path.join(blobsDir, hash), { force: true });
                delete index.blobs[hash];
                removed.push(hash);
            }
        }
        // Clean stale reservations older than retention window
        for (const [resId, res] of Object.entries(index.reservations)) {
            if (live?.attempts.includes(res.attemptId)) continue;
            if (ts - res.at >= orphanRetentionMs) {
                if (validHash(res.hash) && !index.blobs[res.hash] && !Object.values(index.reservations).some(r => r !== res && r.hash === res.hash))
                    await rm(path.join(blobsDir, res.hash), { force: true });
                if (/^[a-f0-9-]{36}$/.test(resId)) await rm(path.join(blobsDir, resId + '.tmp'), { force: true });
                delete index.reservations[resId];
                removed.push(resId);
            }
        }
        if (live || removed.length) await persist();
        return { removed };
    }

    async function stats(projectId) {
        await load();
        return usage(projectId);
    }

    async function archiveRefs(projectId, refs) {
        await load();
        for (const id of refs) {
            const ref = index.refs[id];
            check(ref?.projectId === projectId, '归档产物引用不存在。');
            ref.archived = true;
        }
        await persist();
    }

    // All instances for the same Hub directory share the check/reserve/commit
    // queue. Read the last committed index even after a failed operation.
    const serial = fn => (...args) => {
        const key = process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
        const job = (queues.get(key) ?? Promise.resolve()).then(() => {
            index = undefined;
            return fn(...args);
        });
        const tail = job.catch(() => {}).finally(() => { if (queues.get(key) === tail) queues.delete(key); });
        queues.set(key, tail);
        return job;
    };
    return Object.fromEntries(Object.entries({ put, get, releaseProject, sweep, stats, archiveRefs })
        .map(([name, fn]) => [name, serial(fn)]));
}
