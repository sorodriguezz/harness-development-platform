// What a coding agent is told, in the instruction file it already reads (CLAUDE.md,
// AGENTS.md), about working with HDP. Short on purpose: the file is read on every session,
// and the detail of each tool travels with the tool.
import { MARKDOWN_BLOCK } from './managed-block.ts';

export const AGENT_INSTRUCTIONS = [
  `${MARKDOWN_BLOCK.begin} — written by \`hdp integrate\`; edit outside this block -->`,
  '## Working with HDP',
  '',
  'This repository is governed by HDP. Its tools come from the MCP server `hdp`.',
  '',
  '- Before changing code for a request, call `task_open` with the objective. Keep the task id.',
  '- When you need the rules of the project or the code relevant to the task, call `task_context`.',
  '- When the change is ready, call `task_verify`. The work is done only when it answers PASSED;',
  '  when it answers FAILED, fix what it lists and verify again. Never weaken a test or a check.',
  '- To hand a whole task to the governed runtime of HDP instead of editing yourself, call',
  '  `task_delegate`. Its result waits for the person to approve it.',
  '- Before adding or upgrading a dependency, call `dependency_check`. Do not add what it does not admit.',
  '- Before relying on the API of a library, call `docs_resolve`.',
  '- Approving, applying, granting access and raising budgets are decisions of the person, typed',
  '  as `hdp` commands. Do not run them.',
  MARKDOWN_BLOCK.end,
].join('\n');
