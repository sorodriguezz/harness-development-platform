// Stand-in for the `claude` binary, driven by FAKE_CLAUDE_MODE. It lets the adapter be tested
// through a real child process without spending tokens.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../adapters/agents/claude-code/fixtures/${name}`, import.meta.url)),
    'utf8',
  );

const mode = process.env.FAKE_CLAUDE_MODE ?? 'success';
const prompt = readFileSync(0, 'utf8');

switch (mode) {
  case 'success':
    process.stdout.write(fixture('result-success.json'));
    break;
  case 'multi-turn-error':
    process.stdout.write(fixture('result-multi-turn-error.json'));
    process.exitCode = 1;
    break;
  case 'unrecognized-model':
    process.stdout.write(fixture('result-unrecognized-model.json'));
    process.exitCode = 1;
    break;
  case 'garbage':
    process.stdout.write('this is not json');
    break;
  case 'format-changed':
    process.stdout.write(
      JSON.stringify({ type: 'result', is_error: false, result: 'ok', tokens: { in: 1, out: 1 } }),
    );
    break;
  case 'silent':
    process.exitCode = 1;
    break;
  case 'hang':
    setTimeout(() => {}, 600_000);
    break;
  case 'agentic': {
    // Behaves like the CLI editing files in its working directory.
    const edits = JSON.parse(process.env.FAKE_CLAUDE_EDITS ?? '{}') as Record<string, string>;
    for (const [path, content] of Object.entries(edits)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    process.stdout.write(fixture('result-success.json'));
    break;
  }
  case 'echo': {
    // Reports what the adapter passed, so tests can assert on the invocation itself.
    const base = JSON.parse(fixture('result-success.json'));
    base.result = JSON.stringify({
      prompt,
      args: process.argv.slice(2),
      hasApiKey: 'ANTHROPIC_API_KEY' in process.env || 'ANTHROPIC_AUTH_TOKEN' in process.env,
      maxOutputTokens: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
      cwdEntries: readdirSync('.').length,
    });
    process.stdout.write(JSON.stringify(base));
    break;
  }
  default:
    throw new Error(`unknown FAKE_CLAUDE_MODE ${mode}`);
}
