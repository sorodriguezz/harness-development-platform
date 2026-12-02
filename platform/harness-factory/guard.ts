// Which `hdp` commands are decisions of the person, so that the hook of an agent can refuse
// to let it type them. This is a guard against slips and against instructions found in files
// or web pages, not a security boundary: the agent shares the person's terminal (L-147).
// The authoritative limit remains the kernel, which denies these actions to an agent
// principal; here the principal is the person, so the hook is what stands in the way.

/** Commands that are a decision whatever follows them. */
const DECISIONS = new Set(['apply', 'approve', 'connect', 'disconnect', 'integrate', 'init']);

/** Commands whose subcommand is a decision. */
const DECISION_SUBCOMMAND =
  /^(approve|publish|promote|grant|revoke|expand|unblock|rollback|restore|import|install|remove|exception|exceptions|allow|quarantine|reinstate|update|add|create|build|resolve)$/;
/** Groups where `list`, `show` and the like are reads and only the above are decisions. */
const GROUPS = new Set([
  'repo',
  'grant',
  'budget',
  'quality',
  'spec',
  'tools',
  'snippets',
  'integration',
  'changeset',
  'deps',
  'learning',
  'memory',
  'skill',
  'pack',
  'policy',
  'harness',
  'maintenance',
  'workspace',
  'journal',
  'extension',
  'lifecycle',
  'batch',
  'meta',
]);
/** Subcommands that look like decisions by name and are reads. */
const READS = new Set(['repo add', 'workspace restore-check', 'maintenance verify-backup']);

export interface GuardVerdict {
  allowed: boolean;
  reason?: string;
}

/** Splits a shell line into the simple commands it runs. Quotes are kept as one word. */
function simpleCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let quote: string | undefined;
  const endWord = () => {
    if (word) words.push(word);
    word = '';
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i] as string;
    if (quote) {
      if (c === quote) quote = undefined;
      else word += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '\\' && i + 1 < line.length) {
      i += 1;
      word += line[i];
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '(' || c === ')' || c === '`')
      endCommand();
    else word += c;
  }
  endCommand();
  return commands;
}

/** The words after `hdp`, when this simple command starts hdp in any of its usual forms. */
function afterHdp(words: string[]): string[] | undefined {
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] as string;
    const base = word.split('/').pop() ?? word;
    if (base === 'hdp' || /(^|\/)apps\/cli\/main\.ts$/.test(word)) return words.slice(i + 1);
    // `pnpm hdp ...`, `npm run hdp -- ...`
    if ((base === 'pnpm' || base === 'npm' || base === 'yarn') && words.includes('hdp'))
      return words.slice(words.indexOf('hdp') + 1);
    if (base === 'sh' || base === 'bash' || base === 'zsh') {
      // `bash -c "hdp approve RUN-1"`: the line inside is checked by the caller.
      return undefined;
    }
  }
  return undefined;
}

function decision(args: string[]): string | undefined {
  const words = args.filter((arg, index) => !arg.startsWith('-') && args[index - 1] !== '--cwd');
  const [first, second] = words;
  if (!first) return undefined;
  if (DECISIONS.has(first)) return first;
  if (GROUPS.has(first) && second && DECISION_SUBCOMMAND.test(second) && !READS.has(`${first} ${second}`))
    return `${first} ${second}`;
  return undefined;
}

/** Whether a shell line the agent is about to run types a command that is the person's. */
export function guardShellCommand(line: string, depth = 0): GuardVerdict {
  for (const words of simpleCommands(line)) {
    const args = afterHdp(words);
    const found = args ? decision(args) : undefined;
    if (found)
      return {
        allowed: false,
        reason: `\`hdp ${found}\` is a decision of the person. Tell them what you need and why; they type it.`,
      };
    // A shell started with a line of its own: look inside it.
    const shell = words.findIndex((word) => ['sh', 'bash', 'zsh'].includes(word.split('/').pop() ?? ''));
    const inner = shell >= 0 ? words[words.indexOf('-c', shell) + 1] : undefined;
    if (inner && depth < 3) {
      const verdict = guardShellCommand(inner, depth + 1);
      if (!verdict.allowed) return verdict;
    }
  }
  return { allowed: true };
}
