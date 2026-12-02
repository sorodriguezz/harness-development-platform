// Runs inside the isolated child process of Code Mode. It receives a program and the ids of
// the tools it may use, and talks to its parent in JSON lines. It holds no credentials and
// has no authority: every tool call is a message the parent authorizes and executes.
//
// Layers, from the outside in: the process has no environment, an empty working directory
// and the Node permission model with nothing allowed (no file system, network, child
// processes, workers or native addons); code generation from strings is off; and the
// program runs in its own context where only `tools`, `callTool` and `console.log` exist.
// Only strings cross between the two realms.
import { createInterface } from 'node:readline';
import vm from 'node:vm';

const send = (line: string): void => {
  try {
    process.stdout.write(`${line}\n`);
  } catch {
    // the parent is gone
  }
};

const BOOTSTRAP = `(function (host, toolIdsJson) {
  'use strict';
  const pending = new Map();
  let sequence = 0;
  const call = (tool, input) =>
    new Promise((resolve, reject) => {
      sequence += 1;
      pending.set(sequence, { resolve, reject });
      let payload;
      try {
        payload = JSON.stringify({ type: 'call', id: sequence, tool: String(tool), input: input === undefined ? {} : input });
      } catch (error) {
        pending.delete(sequence);
        reject(new Error('the input of ' + tool + ' is not JSON'));
        return;
      }
      host(payload);
    });
  const tools = {};
  for (const id of JSON.parse(toolIdsJson)) {
    const parts = id.split('.');
    let node = tools;
    parts.forEach((part, index) => {
      if (index === parts.length - 1) {
        const fn = (input) => call(id, input);
        node[part] = node[part] ? Object.assign(fn, node[part]) : fn;
      } else {
        node[part] = node[part] || {};
        node = node[part];
      }
    });
  }
  const freeze = (value) => {
    for (const key of Object.keys(value)) freeze(value[key]);
    return Object.freeze(value);
  };
  const logs = [];
  globalThis.tools = freeze(tools);
  globalThis.callTool = call;
  globalThis.console = Object.freeze({
    log: (...args) => {
      if (logs.length < 200) logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ').slice(0, 2000));
    },
  });
  const done = (ok, value, error) => {
    let payload;
    try {
      payload = JSON.stringify({ type: 'done', ok, value: value === undefined ? null : value, error, logs });
    } catch (failure) {
      payload = JSON.stringify({ type: 'done', ok: false, error: 'the result of the program is not JSON', logs });
    }
    host(payload);
  };
  return {
    deliver(json) {
      const message = JSON.parse(json);
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(new Error(message.error));
    },
    settle(promise) {
      promise.then(
        (value) => done(true, value),
        (error) => done(false, null, String((error && error.message) || error)),
      );
    },
    fail(message) {
      done(false, null, message);
    },
  };
})`;

interface Api {
  deliver(json: string): void;
  settle(promise: unknown): void;
  fail(message: string): void;
}

let api: Api | undefined;

function start(program: string, toolIds: string[], syncTimeoutMs: number): void {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const bootstrap = new vm.Script(BOOTSTRAP, { filename: 'bootstrap.js' }).runInContext(context) as (
    host: (line: string) => void,
    ids: string,
  ) => Api;
  api = bootstrap(send, JSON.stringify(toolIds));
  try {
    const script = new vm.Script(`(async () => {\n'use strict';\n${program}\n})()`, {
      filename: 'program.js',
    });
    api.settle(script.runInContext(context, { timeout: syncTimeoutMs }));
  } catch (error) {
    api.fail(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let message: { type?: string; program?: string; toolIds?: string[]; syncTimeoutMs?: number };
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === 'start' && !api)
    start(String(message.program), message.toolIds ?? [], message.syncTimeoutMs ?? 1000);
  else if (message.type === 'result' && api) api.deliver(line);
});
