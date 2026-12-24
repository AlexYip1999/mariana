import { randomUUID } from 'node:crypto';

// A tree has at most eight workers, five supervisors and one revision per
// supervisor. Even the longest successful run fits well below this bound.
const maxEvents = 112;
const phases = new Set(['planning', 'assigned', 'started', 'reported', 'reviewing',
    'returned', 'accepted', 'synthesizing', 'failed', 'cancelled', 'rejected']);
const endStates = new Set(['failed', 'cancelled', 'rejected']);
const nativeId = /^native\/[a-f0-9]{12}$/;
const active = row => row.status === 'running' || row.status === 'pending';
const label = text => typeof text === 'string' && text.isWellFormed() && text.trim() &&
    !text.includes('\0') && Buffer.byteLength(text) <= 512;

function roster(delegation) {
    const parents = new Map([['', null]]);
    let lead;
    for (const member of delegation?.members ?? []) {
        parents.set(member.agentId, member.depth === 1 ? '' : lead);
        if (member.depth === 1) lead = member.agentId;
    }
    return parents;
}

// Native children become known at spawn time. These identifiers are anonymous
// observations and never replace the separately verified completion receipt.
function observeNative(channel, input, publish) {
    const { agentId, kind } = input;
    if (typeof agentId !== 'string' || !nativeId.test(agentId)) return;
    if (kind === 'started' && channel.parents.size < 3 && !channel.parents.has(agentId)) {
        channel.parents.set(agentId, '');
        publish(channel, { agentId, kind: 'assigned', after: [] });
        publish(channel, { agentId, kind });
    } else if (kind === 'reported' && channel.parents.has(agentId) &&
        !channel.events.some(e => e.agentId === agentId && e.kind === kind)) {
        publish(channel, { agentId, kind });
    }
}

// Rebuild from a strict allowlist. Reports, prompts, paths, private resources
// and adapter errors never belong to the stream, even on a failed turn.
function clean(parents, input, seq, at) {
    if (!input || !phases.has(input.kind) || !parents.has(input.agentId)) return;
    const { kind, agentId, attempt, after, goal, feedback } = input;
    const event = { seq, at, kind, agentId };
    if (attempt !== undefined) {
        if (attempt !== 1 && attempt !== 2) return;
        event.attempt = attempt;
    }
    if (kind === 'assigned') {
        if (!agentId || !Array.isArray(after) || after.length > 3 || new Set(after).size !== after.length ||
            !after.every(id => id !== agentId && parents.get(id) === parents.get(agentId))) return;
        event.after = [...after];
        if (goal !== undefined) {
            if (!label(goal)) return;
            event.goal = goal;
        }
    }
    if (kind === 'returned') {
        if (!agentId || !label(feedback)) return;
        event.feedback = feedback;
    }
    return event;
}

// A damaged optional timeline must never prevent reopening a verified delivery.
export function restoreProgress(row) {
    delete row.progressId;
    if (row.progress === undefined) return;
    const saved = row.progress;
    delete row.progress;
    if ((!row.delegation && !row.nativeTeam && !row.memberId) ||
        !Array.isArray(saved) || !saved.length || saved.length > maxEvents) return;
    const parents = roster(row.delegation);
    const events = [];
    for (const item of saved) {
        if (item?.seq !== events.length + 1 || typeof item.at !== 'string' || item.at.length !== 24 ||
            !Number.isFinite(Date.parse(item.at))) return;
        if (row.nativeTeam && item.agentId !== '') {
            const id = item.agentId;
            if (typeof id !== 'string' || !nativeId.test(id) ||
                (row.children && (!Array.isArray(row.children) || !row.children.includes(id.slice(7))))) return;
            const expected = ['assigned', 'started', 'reported'][events.filter(e => e.agentId === id).length];
            if (item.kind !== expected || item.goal !== undefined || item.feedback !== undefined) return;
            if (item.kind === 'assigned') {
                if (parents.size >= 3 || item.after?.length !== 0) return;
                parents.set(id, '');
            }
        }
        if (!row.delegation && !item.agentId && !endStates.has(item.kind) &&
            !['started', 'reported'].includes(item.kind)) return;
        const event = clean(parents, item, item.seq, item.at);
        if (!event) return;
        // Older archives only have a per-order sequence. A missing or invalid
        // run ordinal can fall back to timestamp ordering without losing it.
        if (Number.isSafeInteger(item.ordinal) && item.ordinal >= item.seq &&
            item.ordinal > (events.at(-1)?.ordinal ?? 0)) event.ordinal = item.ordinal;
        events.push(event);
    }
    row.progress = events;
}

// Live frames are routed by the native run, command AND seat. Neither a shared
// agent ID nor D1 alone distinguishes two simultaneous conversations.
export function createProgress(host, capabilities) {
    const sessions = new Map();
    const listeners = new Set();
    const enabled = capabilities.progress === true && typeof host.onProgress === 'function';

    function begin(id, task, steps) {
        if (!enabled) return;
        const chat = id.startsWith('chat-');
        // Multiple orders can report in the same millisecond. Assign this
        // sequence at ingress, before coalescing snapshots for slow readers.
        let ordinal = Math.max(0, ...steps.flatMap(s => (s.progress ?? []).map(e => e.ordinal ?? 0)));
        const nextOrdinal = () => ++ordinal;
        const channels = steps.map((step, i) => {
            if (step.reused || (step.status && !active(step))) return;
            if (!step.delegation && !(step.nativeTeam ? capabilities.nativeProgress : !chat && capabilities.orderProgress)) return;
            return {
                target: step.memberId, order: step.id, parents: roster(step.delegation),
                native: step.nativeTeam, custom: !!step.delegation,
                action: chat ? 'answer' : 'step-' + (i + 1),
                progressId: randomUUID(), events: [], nextOrdinal,
            };
        });
        if (channels.some(Boolean)) sessions.set(id, { task, channels });
    }

    const snapshot = channel => ({ progressId: channel.progressId, progress: [...channel.events] });
    function notify(frame) {
        for (const listener of listeners) {
            try { listener(frame); } catch { listeners.delete(listener); }
        }
    }
    function publish(channel, event) {
        if (channel.events.length >= maxEvents) return;
        const item = clean(channel.parents, event, channel.events.length + 1, new Date().toISOString());
        if (!item) return;
        item.ordinal = channel.nextOrdinal();
        channel.events.push(item);
        if (listeners.size) notify(snapshot(channel));
    }

    if (enabled) host.onProgress(({ id, command, target, event }) => {
        const session = sessions.get(id);
        if (!session || typeof command !== 'string') return;
        const [ticket, revision, action, attempt, ...rest] = command.split('/');
        const channel = session.channels.find(ch => ch && !ch.closed && ch.target === target &&
            (ch.order ? command === ch.order : ticket === session.task && /^\d+$/.test(revision) && action === ch.action &&
                (attempt === undefined || /^\d+$/.test(attempt)) && !rest.length));
        if (!channel || !event) return;
        if (channel.custom) publish(channel, event);
        else if (event.agentId === '' && ['started', 'reported', 'failed', 'cancelled'].includes(event.kind)) {
            publish(channel, { kind: event.kind, agentId: '' });
        } else if (channel.native) observeNative(channel, event, publish);
    });

    // Publish the most recent full prefix on reconnect. A slow client may
    // skip intermediate frames without losing any individual events.
    function subscribe(listener, watch = false) {
        for (const { channels } of sessions.values()) {
            // A reconnect during D2 may have missed the final events of D1.
            // Only retain prefixes for the lifetime of their parent run.
            for (const ch of channels) if (ch && (!ch.closed || (watch && ch.archived))) listener(snapshot(ch));
        }
        const receive = watch ? listener : frame => { if (!frame.sync) listener(frame); };
        listeners.add(receive);
        return () => listeners.delete(receive);
    }

    // Only a successful store write wakes readers. Never send results,
    // approvals or private content over this display-only connection.
    function committed(scope, finished) {
        // Only local watchers see these identifiers. Never forward sync frames
        // to HTTP progress clients or put message text in a desktop event.
        notify({ sync: scope, ...(finished?.length && { finished }) });
    }

    // Persist terminal timelines alongside the original message or order.
    // In-flight views are copied only into API responses, not into planning,
    // revision checks, model inputs or the storage write loop.
    function capture(id, records) {
        sessions.get(id)?.channels.forEach((channel, i) => {
            const row = records[i];
            if (!channel || !row || active(row)) return;
            // The workflow can acknowledge cancellation before the endpoint
            // thread observes its stop token. Archive that authoritative stop
            // once, and ignore any late worker messages for this command.
            if (!channel.closed) {
                if (channel.events.length && endStates.has(row.status) &&
                    !channel.events.some(e => e.agentId === '' && e.kind === row.status)) {
                    publish(channel, { kind: row.status, agentId: '' });
                }
                channel.closed = true;
            }
            // A failed write is retried with a fresh copy of the original
            // record. Reattach the frozen prefix without publishing it twice.
            if (channel.native && row.children && [...channel.parents.keys()].some(key =>
                key && !row.children.includes(key.slice(7)))) return;
            if (channel.events.length) {
                row.progress = [...channel.events];
                channel.archived = true;
            }
        });
    }

    function view(id, records) {
        const session = sessions.get(id);
        if (!session) return records;
        return records.map((row, i) => {
            const ch = session.channels[i];
            return ch && !ch.closed && active(row) ? { ...row, ...snapshot(ch) } : row;
        });
    }

    return { begin, capture, view, subscribe, committed, end: id => sessions.delete(id) };
}
