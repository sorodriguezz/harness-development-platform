// Generates a concise AGENTS.md for a consumer repository (spec §5.2): a map of where things
// are and how to check a change, not a copy of the skills. HDP prints it; a person decides
// whether to save it.

export interface AgentsMdInput {
  repositoryId: string;
  checks: { id: string; command: string }[];
  protectedPaths: string[];
}

export function renderAgentsMd(input: AgentsMdInput): string {
  const lines = [
    `# AGENTS.md — ${input.repositoryId}`,
    '',
    'This repository is governed by HDP. Work on a task, inside its scope and budget.',
    '',
    '## Start a task',
    '',
    '- `hdp task show <TASK>` — objective, acceptance criteria, scope and risk.',
    '- `hdp skills list --task <TASK>` — the engineering guidance that applies.',
    '- Change only repositories and paths in the task scope.',
    '',
    '## Check a change',
    '',
    ...(input.checks.length
      ? input.checks.map((check) => `- \`${check.command}\` — ${check.id}`)
      : ['- No quality profile is approved yet: `hdp quality init` proposes one.']),
    '',
    '## Finish a task',
    '',
    '- `hdp verify <TASK>` decides whether the change is verified. A message saying it is done',
    '  is not evidence.',
    '- Do not delete, skip or weaken a test to make a change pass.',
  ];
  if (input.protectedPaths.length) {
    lines.push(
      `- Protected acceptance files (${input.protectedPaths.join(', ')}) cannot be modified;`,
      '  a change to them needs the approval of the person who owns the requirement.',
    );
  }
  lines.push('- The quality profile in `.harness/quality.yaml` only changes with user approval.', '');
  return lines.join('\n');
}
