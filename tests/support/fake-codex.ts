// Stand-in for the `codex` binary, driven by FAKE_CODEX_MODE. It lets the adapter be tested
// through a real child process without spending the subscription.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../adapters/agents/codex/fixtures/${name}`, import.meta.url)),
    'utf8',
  );

const mode = process.env.FAKE_CODEX_MODE ?? 'success';
const prompt = readFileSync(0, 'utf8');
const event = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const usage = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
});
const said = (id: string, text: string) =>
  event({ type: 'item.completed', item: { id, type: 'agent_message', text } });

switch (mode) {
  case 'success':
    process.stdout.write(fixture('exec-single.jsonl'));
    break;
  case 'agentic': {
    // Behaves like the CLI editing files in its working directory.
    const edits = JSON.parse(process.env.FAKE_CODEX_EDITS ?? '{}') as Record<string, string>;
    event({ type: 'thread.started', thread_id: 'fake' });
    event({ type: 'turn.started' });
    let step = 0;
    for (const [path, content] of Object.entries(edits)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      step += 1;
      event({
        type: 'item.completed',
        item: {
          id: `item_${step}`,
          type: 'file_change',
          changes: [{ path, kind: 'update' }],
          status: 'completed',
        },
      });
    }
    said('item_done', 'done');
    event({ type: 'turn.completed', usage: usage(19_000 * (step + 1), 17_000 * (step + 1), 40) });
    break;
  }
  case 'steps': {
    // An agent that keeps going: one command after another, leaving a file per step so a
    // test can see how far it got. It reports what it used only if it gets to the end.
    const steps = Number(process.env.FAKE_CODEX_STEPS ?? 5);
    const wait = Number(process.env.FAKE_CODEX_STEP_MS ?? 60);
    event({ type: 'thread.started', thread_id: 'fake' });
    event({ type: 'turn.started' });
    for (let step = 1; step <= steps; step += 1) {
      const item = { id: `item_${step}`, type: 'command_execution', command: 'true' };
      event({ type: 'item.started', item: { ...item, status: 'in_progress' } });
      writeFileSync(`step-${step}.txt`, 'reached\n');
      event({ type: 'item.completed', item: { ...item, exit_code: 0, status: 'completed' } });
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    said('item_done', 'done');
    event({ type: 'turn.completed', usage: usage(19_000 * (steps + 1), 17_000 * (steps + 1), 10 * steps) });
    break;
  }
  case 'usage-limit':
    event({ type: 'thread.started', thread_id: 'fake' });
    event({ type: 'turn.started' });
    event({ type: 'error', message: "You've hit your usage limit. Try again at 4:05 PM." });
    event({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again at 4:05 PM." } });
    process.exitCode = 1;
    break;
  case 'failed':
    event({ type: 'turn.started' });
    event({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } });
    process.exitCode = 1;
    break;
  case 'garbage':
    process.stdout.write('this is not json');
    break;
  case 'format-changed':
    event({ type: 'turn.started' });
    event({ type: 'turn.completed', tokens: { in: 1, out: 1 } });
    break;
  case 'no-result':
    event({ type: 'thread.started', thread_id: 'fake' });
    event({ type: 'turn.started' });
    break;
  case 'silent':
    process.exitCode = 1;
    break;
  case 'hang':
    setTimeout(() => {}, 600_000);
    break;
  case 'echo':
    // Reports what the adapter passed, so tests can assert on the invocation itself.
    event({ type: 'turn.started' });
    said(
      'item_0',
      JSON.stringify({
        prompt,
        args: process.argv.slice(2),
        hasApiKey: 'OPENAI_API_KEY' in process.env || 'CODEX_API_KEY' in process.env,
        cwd: process.cwd(),
        cwdEntries: readdirSync('.').length,
      }),
    );
    event({ type: 'turn.completed', usage: usage(18_379, 13_952, 5) });
    break;
  default:
    process.stderr.write(`unknown FAKE_CODEX_MODE ${mode}\n`);
    process.exitCode = 2;
}
