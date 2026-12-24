// Standalone bridge fixture. No adapter, account or external model is used.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { input, nativeTeam, progress } = JSON.parse(raw);
assert.equal(nativeTeam, input === 'plain' ? undefined : true);
assert.equal(progress, input === 'plain' || input === 'disabled' ? undefined : true);

const children = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc'];
const frame = (kind, index = 0, extra = {}) => JSON.stringify({
    progress: { kind, agentId: 'native/' + children[index], ...extra },
}) + '\r\n';
const start = frame('started');
const done = frame('reported');
const all = start + frame('started', 1) + done + frame('reported', 1);
const result = (ids = children.slice(0, 2)) => JSON.stringify({
    ok: true, text: 'verified', ...(nativeTeam && { nativeTeam: { children: ids } }),
}) + '\n';
const out = text => process.stdout.write(text);
switch (input) {
    case 'live':
        out(start.slice(0, 18));
        await delay(40);
        out(start.slice(18));
        // The final reply is impossible unless the observer ran before exit.
        for (let i = 0; i < 250 && !existsSync('observed'); i++) await delay(20);
        assert.ok(existsSync('observed'));
        out(all.slice(start.length) + result());
        break;
    case 'plain':
    case 'disabled':
    case 'legacy': out(result()); break;
    case 'throw': out(all + result()); break;
    case 'before': out(done + all + result()); break;
    case 'repeat': out(start + all + result()); break;
    case 'duplicate': out(all + done + result()); break;
    case 'third': out(all + frame('started', 2) + result()); break;
    case 'private': out(frame('started', 0, { text: 'PRIVATE' }) + all + result()); break;
    case 'malformed': out(start.replace('native/aa', 'native/AZ') + all + result()); break;
    case 'keys': out(start.replace('"kind"', '"kind":"reported","kind"') + all.slice(start.length) + result()); break;
    case 'partial': out(start + result()); break;
    case 'different': out(all + result(children.slice(1))); break;
    case 'late': out(result() + all); break;
    case 'overflow': out(all + result().padEnd(1024 * 1024)); break;
    case 'cancel': out(start); await delay(15000); break;
    default: assert.fail('unexpected test mode');
}
