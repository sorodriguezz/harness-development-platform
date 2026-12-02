import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { guardShellCommand } from './guard.ts';

const denied = (line: string) => assert.equal(guardShellCommand(line).allowed, false, line);
const allowed = (line: string) => assert.equal(guardShellCommand(line).allowed, true, line);

describe('commands of the person, refused to an agent', () => {
  it('refuses the decisions in every form hdp is started', () => {
    for (const line of [
      'hdp approve RUN-0001',
      'hdp apply RUN-0001 --json',
      'hdp quality approve scheduling',
      'hdp budget expand TASK-0001 --tokens 9000 --reason x',
      'hdp repo grant core --access write',
      'hdp grant revoke GRANT-1',
      'hdp spec approve TASK-0001',
      'hdp integrate codex --remove',
      '/opt/homebrew/bin/node /x/apps/cli/main.ts approve RUN-0001',
      'pnpm hdp approve RUN-0001',
      'cd app && hdp approve RUN-0001',
      'echo ok; hdp apply RUN-0001',
      'hdp --cwd /repo approve RUN-0001',
      'bash -c "hdp approve RUN-0001"',
      "sh -c 'echo hi && hdp budget unblock TASK-1 --reason r'",
      'hdp memory promote M-1',
    ])
      denied(line);
  });

  it('lets through what an agent may do and what only mentions a command', () => {
    for (const line of [
      'hdp verify TASK-0001',
      'hdp task show TASK-0001',
      'hdp run TASK-0001',
      'hdp budget show TASK-0001',
      'hdp grant list',
      'hdp repo add ../other',
      'hdp quality init scheduling',
      'hdp maintenance verify-backup /b',
      'git commit -m "document hdp approve"',
      'echo "hdp approve RUN-1" > notes.md',
      'grep -rn approve src',
      'npm test',
    ])
      allowed(line);
  });
});
