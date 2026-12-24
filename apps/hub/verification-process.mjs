// Separate, disposable process. Receives a registry entry only from the Hub.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

try {
    // Signal after runtime initialization, before reading any project data.
    process.stdout.write('ready\n');
    const { source, data, timeoutMs } = JSON.parse(readFileSync(0, 'utf8'));
    const context = vm.createContext(Object.assign(Object.create(null), { raw: JSON.stringify(data) }), {
        codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
    });
    const result = vm.runInContext('(() => { "use strict"; const input = JSON.parse(raw);\n' +
        source + '\nreturn JSON.stringify(verify(input)); })()', context, { timeout: timeoutMs });
    if (typeof result !== 'string' || Buffer.byteLength(result) > 16384) process.exitCode = 2;
    else process.stdout.write(result);
} catch (err) {
    process.exitCode = err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 3 : 2;
}
