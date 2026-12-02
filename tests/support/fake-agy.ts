// Stand-in for the `agy` binary, driven by FAKE_AGY_MODE. It lets the adapter be tested
// through a real child process without spending the subscription.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../adapters/agents/agy/fixtures/${name}`, import.meta.url)), 'utf8');

const mode = process.env.FAKE_AGY_MODE ?? 'success';
const event = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const usage = (input: number, cacheRead: number, output: number) => ({
  input_tokens: input,
  output_tokens: output,
  thinking_tokens: 0,
  cache_read_tokens: cacheRead,
  total_tokens: input + output,
});
const step = (state: string, step_type: string, extra: Record<string, unknown> = {}) =>
  event({ event: 'step_update', step_update: { state, step_type, ...extra } });
const result = (response: string, total: ReturnType<typeof usage>) =>
  event({ event: 'result', result: { status: 'SUCCESS', response, usage: total } });
const argument = (flag: string) => process.argv[process.argv.indexOf(flag) + 1];

switch (mode) {
  case 'success':
    process.stdout.write(fixture('run-single.jsonl'));
    break;
  case 'agentic': {
    const edits = JSON.parse(process.env.FAKE_AGY_EDITS ?? '{}') as Record<string, string>;
    let calls = 0;
    for (const [path, content] of Object.entries(edits)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      calls += 1;
      step('DONE', 'agent_response', { usage: usage(2_000, 8_500, 50) });
      step('ACTIVE', 'tool', { tool_name: 'edit_file' });
      step('DONE', 'tool', { tool_name: 'edit_file' });
    }
    step('DONE', 'agent_response', { usage: usage(2_000, 9_000, 5) });
    result('done', usage(2_000 * (calls + 1), 8_500 * calls + 9_000, 50 * calls + 5));
    break;
  }
  case 'steps': {
    // An agent that keeps calling tools, leaving a file per step.
    const steps = Number(process.env.FAKE_AGY_STEPS ?? 5);
    const wait = Number(process.env.FAKE_AGY_STEP_MS ?? 60);
    for (let n = 1; n <= steps; n += 1) {
      writeFileSync(`step-${n}.txt`, 'reached\n');
      step('DONE', 'agent_response', { usage: usage(5_000, 5_000, 50) });
      step('ACTIVE', 'tool', { tool_name: 'run_command' });
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    step('DONE', 'agent_response', { usage: usage(5_000, 5_000, 5) });
    result('done', usage(5_000 * (steps + 1), 5_000 * (steps + 1), 50 * steps + 5));
    break;
  }
  case 'usage-limit':
    event({ event: 'result', result: { status: 'ERROR', error: 'You have reached your usage limit' } });
    process.exitCode = 1;
    break;
  case 'format-changed':
    step('DONE', 'agent_response', { usage: { in: 1, out: 1 } });
    break;
  case 'garbage':
    process.stdout.write('this is not json');
    break;
  case 'no-result':
    step('DONE', 'user_input');
    break;
  case 'silent':
    process.exitCode = 1;
    break;
  case 'hang':
    setTimeout(() => {}, 600_000);
    break;
  case 'echo':
    step('DONE', 'agent_response', { usage: usage(10_647, 0, 4) });
    result(
      JSON.stringify({
        args: process.argv.slice(2),
        settings: JSON.parse(argument('--settings') ?? '{}'),
        hasApiKey: 'GEMINI_API_KEY' in process.env || 'GOOGLE_API_KEY' in process.env,
        cwd: process.cwd(),
        cwdEntries: readdirSync('.').length,
      }),
      usage(10_647, 0, 4),
    );
    break;
  default:
    process.stderr.write(`unknown FAKE_AGY_MODE ${mode}\n`);
    process.exitCode = 2;
}
