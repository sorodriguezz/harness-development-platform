// A stand-in for a company command line tool: `service inspect <name> --format json`.
// It appends one line per run to FAKE_CLI_LOG so tests can tell whether it really ran.
import { appendFileSync } from 'node:fs';

const [group, action, name] = process.argv.slice(2);
if (process.env.FAKE_CLI_LOG)
  appendFileSync(process.env.FAKE_CLI_LOG, `${process.argv.slice(2).join(' ')}\n`);
if (group !== 'service' || action !== 'inspect' || !name) {
  console.error('usage: company-cli service inspect <name> --format json');
  process.exit(2);
}
if (name === 'missing') {
  console.error(`no service named ${name}`);
  process.exit(3);
}
console.log(
  JSON.stringify({
    service: name,
    valid: name !== 'broken',
    args: process.argv.slice(2),
    envKeys: Object.keys(process.env).sort(),
  }),
);
