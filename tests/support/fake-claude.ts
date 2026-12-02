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

/** A captured result as the CLI prints it in a stream: one line. */
const line = (name: string) => `${JSON.stringify(JSON.parse(fixture(name)))}\n`;

const mode = process.env.FAKE_CLAUDE_MODE ?? 'success';
const prompt = readFileSync(0, 'utf8');

switch (mode) {
  case 'success':
    process.stdout.write(line('result-success.json'));
    break;
  case 'multi-turn-error':
    process.stdout.write(line('result-multi-turn-error.json'));
    process.exitCode = 1;
    break;
  case 'unrecognized-model':
    process.stdout.write(line('result-unrecognized-model.json'));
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
    process.stdout.write(line('result-success.json'));
    break;
  }
  case 'stream':
    // The events of a real invocation with two turns, as captured.
    process.stdout.write(fixture('stream-agentic.jsonl'));
    break;
  case 'turns': {
    // An agent that keeps going: one turn after another, each reading everything again,
    // leaving a file per turn so a test can see how far it got.
    const turns = Number(process.env.FAKE_CLAUDE_TURNS ?? 5);
    const perTurn = Number(process.env.FAKE_CLAUDE_TURN_TOKENS ?? 4000);
    const wait = Number(process.env.FAKE_CLAUDE_TURN_MS ?? 60);
    const event = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
    event({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5' });
    for (let turn = 1; turn <= turns; turn += 1) {
      writeFileSync(`turn-${turn}.txt`, 'reached\n');
      const usage = {
        input_tokens: 2,
        cache_creation_input_tokens: turn === 1 ? perTurn - 12 : 0,
        cache_read_input_tokens: turn === 1 ? 0 : perTurn - 12,
        output_tokens: 10,
      };
      // A turn is reported in more than one line when it has more than one block.
      for (const block of ['text', 'tool_use'])
        event({
          type: 'assistant',
          message: { id: `msg_${turn}`, role: 'assistant', content: [{ type: block }], usage },
        });
      event({ type: 'rate_limit_event' });
      await new Promise((resolve) => setTimeout(resolve, wait));
      event({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }] } });
    }
    const base = JSON.parse(fixture('result-success.json'));
    base.num_turns = turns;
    base.usage = {
      input_tokens: 2 * turns,
      cache_creation_input_tokens: perTurn - 12,
      cache_read_input_tokens: (perTurn - 12) * (turns - 1),
      output_tokens: 40 * turns,
      output_tokens_details: { thinking_tokens: 0 },
    };
    event(base);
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
    process.stdout.write(`${JSON.stringify(base)}\n`);
    break;
  }
  default:
    throw new Error(`unknown FAKE_CLAUDE_MODE ${mode}`);
}
