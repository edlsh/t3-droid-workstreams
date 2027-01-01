// `--doctor`: checks the setup step by step, and says what to do about each step that fails.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { connect, DaemonError, daemonEnv, findDroid, isExecutable, listening, type DaemonOptions } from './daemon.ts';
import { authError } from './errors.ts';
import { inspectModelMenu } from './model-menu.ts';
import { usableModels } from './options.ts';
import { inspectPromptFile } from './prompts.ts';
import { redact } from './redact.ts';

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Reports each check through `print` and returns whether all of them passed. */
export async function doctor(options: DaemonOptions, print: (line: string) => void, defaultModel?: string, configDir?: string): Promise<boolean> {
  let passed = true;
  let droidOk = true;
  const ok = (text: string) => print(`ok      ${text}`);
  const failed = (text: string) => {
    passed = false;
    print(`FAILED  ${text}`);
  };
  const skipped = (text: string) => print(`skipped ${text}`);

  ok(`Node ${process.versions.node}`);

  if (configDir !== undefined) {
    const menu = inspectModelMenu(join(configDir, 'models.json'));
    if (menu.status === 'ok') {
      const parts = [plural(menu.menu.order.length, 'order group'), `${menu.menu.hide.length} hidden`];
      if (menu.menu.nativeAfter !== undefined) parts.push('nativeAfter set');
      if (menu.menu.nativeWorkers !== undefined) parts.push(plural(menu.menu.nativeWorkers.length, 'native worker'));
      ok(`models.json (${parts.join(', ')})`);
    } else if (menu.status === 'invalid') {
      failed(`models.json is invalid: ${menu.reason}`);
    }

    const prompt = inspectPromptFile(join(configDir, 'prompt.md'));
    if (prompt.status === 'ok') ok(`prompt.md (${plural(prompt.lines, 'line')}, ${plural(prompt.bytes, 'byte')})`);
    else if (prompt.status === 'empty') ok(`prompt.md (empty, ${plural(prompt.bytes, 'byte')}, ignored)`);
    else if (prompt.status === 'invalid') failed(`prompt.md is invalid: ${prompt.reason}`);
    else skipped('prompt.md (not present)');
  }

  const { apiKey, droidPath, port } = options;
  if (droidPath === undefined) {
    droidOk = false;
    failed('droid was not found. Install it (https://docs.factory.com/droid-cli/quickstart), or set DROID_WS_DROID to its full path.');
  } else if (!isExecutable(droidPath)) {
    droidOk = false;
    failed(`${droidPath} is not a program that can be run. Set DROID_WS_DROID to the full path of droid.`);
  } else {
    try {
      const { stdout } = await promisify(execFile)(droidPath, ['--version'], { env: daemonEnv(process.env, droidPath), timeout: 20_000 });
      ok(`droid ${stdout.trim()} at ${droidPath}`);
    } catch (error) {
      droidOk = false;
      failed(`${droidPath} --version did not work: ${redact((error as Error).message, apiKey).trim()}. Reinstall droid, or set DROID_WS_DROID to one that works.`);
    }
  }

  if (apiKey === '') {
    if (await listening(port)) ok(`something listens on port ${port}`);
    else skipped(`no daemon on port ${port} yet. It starts with the first thread.`);
    failed("FACTORY_API_KEY is not set here. T3 Code passes the one in this provider's environment variables. To check a key, set it in this terminal too.");
    skipped('models, which need the key');
    return passed;
  }

  const running = await listening(port);
  if (!droidOk && !running) {
    skipped('the daemon, the key and the models, which need droid');
    return passed;
  }
  if (running) {
    skipped('whether agents can run droid, because the daemon was already running and keeps the PATH it started with. If they cannot, stop it when no agent is working. A new one starts by itself.');
  } else if (droidPath !== undefined && findDroid({ ...daemonEnv(process.env, droidPath), DROID_WS_DROID: 'droid' }) === undefined) {
    failed(`agents cannot run droid, which they need to share documents: ${droidPath} has another name, and there is no droid on PATH. Set DROID_WS_DROID to a file named droid.`);
  } else {
    ok('agents can run droid');
  }

  try {
    const droid = await connect(options);
    ok(`the droid daemon answers on port ${port}`);
    ok('Factory accepts the key');
    try {
      const models = usableModels(await droid.models.list());
      if (models.length > 0) ok(plural(models.length, 'model'));
      else failed('this Factory account has no usable models. Ask whoever runs your Factory organization to allow some.');
      if (defaultModel !== undefined && !models.some((model) => model.id === defaultModel)) {
        failed('DROID_WS_MODEL is not a usable model ID. Choose an available orchestrator model or unset it to use the Droid default.');
      }
    } catch (error) {
      const reason = authError(error)?.message ?? `${redact((error as Error).message, apiKey)}. Run this again, and update droid if it stays.`;
      failed(`the daemon could not list the models: ${reason}`);
    } finally {
      droid.disconnect();
    }
  } catch (error) {
    if (error instanceof DaemonError && error.reason === 'key-refused') {
      ok(`the droid daemon answers on port ${port}`);
      failed(`${error.message}\n        Create a key at https://app.factory.ai/settings/api-keys, for the account that droid is signed in to.`);
    } else {
      if (error instanceof DaemonError && error.reason === 'signed-out') ok(`the droid daemon answers on port ${port}`);
      failed(redact((error as Error).message, apiKey));
    }
    skipped('models, which need the connection');
  }
  return passed;
}
