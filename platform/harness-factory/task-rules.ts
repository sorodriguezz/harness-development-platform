/**
 * The few rules an executor needs in front of it. The kernel enforces the full policy outside
 * the model; this is a reminder of it, not its source.
 */
export const TASK_RULES = [
  'Work only on this task, inside its scope: the repositories and paths listed below.',
  'Do not modify protected acceptance files or the quality profile; they define how the work is judged.',
  'Do not delete, skip or weaken a test to make a change pass.',
  'Do not add or change a dependency without admission (hdp deps evaluate).',
  'A change is verified only by `hdp verify`. Saying it is done is not evidence.',
  'If something needed lies outside the scope, report it instead of widening the scope.',
].join('\n');
