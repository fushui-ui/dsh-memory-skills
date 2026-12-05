import { resolve, isAbsolute, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWorkbench } from './src/workbench/server.mjs';
import { WORKBENCH_PROJECT_ROOT } from './src/workbench/application.mjs';

export async function main(args = process.argv.slice(2)) {
  const flags = new Map();
  for (let index = 0; index < args.length; index += 2) {
    if (!['--data', '--port'].includes(args[index]) || flags.has(args[index]) || !args[index + 1]) throw new Error('WORKBENCH_ARGUMENTS_INVALID');
    flags.set(args[index], args[index + 1]);
  }
  const data = flags.get('--data') ?? 'data/workbench';
  if (isAbsolute(data) || /^[/\\]|^[A-Za-z]:/u.test(data)) throw new Error('WORKBENCH_DATA_MUST_BE_RELATIVE');
  const portText = flags.get('--port') ?? '0';
  if (!/^\d{1,5}$/u.test(portText) || Number(portText) > 65535) throw new Error('WORKBENCH_PORT_INVALID');
  const instance = await startWorkbench({ dataDirectory: data, port: Number(portText) });
  // Deliberately no token, body, source text or configuration output.
  process.stdout.write(`url=${instance.url}\nmode=mock-only; nativeDshVerified=false\ndataDirectory=${resolve(WORKBENCH_PROJECT_ROOT, data)}\n`);
  return instance;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let instance;
  try {
    instance = await main();
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      try { await instance.close(); } catch { process.stderr.write('WORKBENCH_CLOSE_FAILED\n'); process.exitCode = 1; }
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  } catch { process.stderr.write('WORKBENCH_START_FAILED\n'); process.exitCode = 1; }
}
