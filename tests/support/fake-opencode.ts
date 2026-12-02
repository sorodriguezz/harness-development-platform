// Stand-in for the `opencode` binary, driven by FAKE_OPENCODE_MODE. It lets the adapter be
// tested through a real child process without spending the subscription.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../adapters/agents/opencode/fixtures/${name}`, import.meta.url)),
    'utf8',
  );

const mode = process.env.FAKE_OPENCODE_MODE ?? 'success';
const event = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const finish = (reason: string, input: number, cacheRead: number, cacheWrite: number, output: number) =>
  event({
    type: 'step_finish',
    part: { reason, tokens: { input, output, reasoning: 0, cache: { read: cacheRead, write: cacheWrite } } },
  });

switch (mode) {
  case 'success':
    process.stdout.write(fixture('run-single.jsonl'));
    break;
  case 'agentic': {
    const edits = JSON.parse(process.env.FAKE_OPENCODE_EDITS ?? '{}') as Record<string, string>;
    event({ type: 'step_start', part: {} });
    for (const [path, content] of Object.entries(edits)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      finish('tool-calls', 4, 5_000, 10_000, 50);
    }
    event({ type: 'text', part: { text: 'done' } });
    finish('stop', 4, 15_000, 100, 5);
    break;
  }
  case 'steps': {
    // An agent that keeps calling tools, leaving a file per step.
    const steps = Number(process.env.FAKE_OPENCODE_STEPS ?? 5);
    const wait = Number(process.env.FAKE_OPENCODE_STEP_MS ?? 60);
    for (let step = 1; step <= steps; step += 1) {
      writeFileSync(`step-${step}.txt`, 'reached\n');
      finish('tool-calls', 4, 5_000, 10_000, 50);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    event({ type: 'text', part: { text: 'done' } });
    finish('stop', 4, 15_000, 100, 5);
    break;
  }
  case 'usage-limit':
    event({ type: 'error', error: { type: 'ApiError', message: 'You have hit your usage limit' } });
    process.exitCode = 1;
    break;
  case 'garbage':
    process.stdout.write('this is not json');
    break;
  case 'format-changed':
    event({ type: 'step_finish', part: { reason: 'stop', tokens: { in: 1, out: 1 } } });
    break;
  case 'no-result':
    event({ type: 'step_start', part: {} });
    break;
  case 'silent':
    process.exitCode = 1;
    break;
  case 'hang':
    setTimeout(() => {}, 600_000);
    break;
  case 'echo':
    event({
      type: 'text',
      part: {
        text: JSON.stringify({
          args: process.argv.slice(2),
          permission: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').permission,
          hasApiKey: 'ANTHROPIC_API_KEY' in process.env || 'OPENAI_API_KEY' in process.env,
          cwd: process.cwd(),
          cwdEntries: readdirSync('.').length,
        }),
      },
    });
    finish('stop', 4, 5_446, 9_926, 4);
    break;
  default:
    process.stderr.write(`unknown FAKE_OPENCODE_MODE ${mode}\n`);
    process.exitCode = 2;
}
