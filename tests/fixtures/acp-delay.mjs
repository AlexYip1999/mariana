// Mock the bridge itself. Both processes have a finite lifetime if tree cleanup regresses.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

if (process.argv[2] === 'descendant') {
    writeFileSync('ready', String(process.pid) + '!', { flag: 'wx' });
    await delay(10_000);
} else {
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) data += chunk;
    const { operation, input } = JSON.parse(data);
    if (operation !== 'execute' || !['delay', 'spawn'].includes(input)) throw new Error('unexpected request');
    if (input === 'spawn') {
        spawn(process.execPath, [fileURLToPath(import.meta.url), 'descendant'], {
            windowsHide: true, shell: false, stdio: ['ignore', 'inherit', 'ignore'],
        });
    }
    await delay(10_000);
    process.stdout.write(JSON.stringify({ ok: true, text: 'late reply' }) + '\n');
}
