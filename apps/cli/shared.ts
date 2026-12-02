// Types and argument helpers shared by every command module.
import type { parseArgs } from 'node:util';
import { HdpError } from '../../core/contracts/index.ts';
import type { Harness } from '../../platform/harness-factory/index.ts';

export type OptionSpec = NonNullable<Parameters<typeof parseArgs>[0]>['options'];
export type Values = Record<string, string | boolean | undefined>;

export interface Context {
  cwd: string;
  args: string[];
  values: Values;
  /** Every command of the CLI, by name. */
  commands: readonly string[];
  harness(): Promise<Harness>;
}

export interface Command {
  usage: string;
  summary: string;
  options?: OptionSpec;
  run(context: Context): Promise<unknown> | unknown;
  render?(result: never): string;
  /**
   * A command that diagnoses the harness: it runs even when the configuration has problems
   * that would stop every other command, so that it can show them.
   */
  diagnostic?: boolean;
  /** Process exit code for a result that is not an error but is not a success either. */
  exitCode?(result: never): number;
}

export function list(value: string | boolean | undefined): string[] {
  return typeof value === 'string'
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

export function integer(value: string | boolean | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (typeof value !== 'string' || !Number.isInteger(parsed) || parsed < 0) {
    throw new HdpError('usage', `--${name} must be a non-negative integer`);
  }
  return parsed;
}

export function oneOf<T extends string>(
  value: string | boolean | undefined,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new HdpError('usage', `--${name} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

export function required(value: string | undefined, what: string): string {
  if (!value) throw new HdpError('usage', `missing ${what}`);
  return value;
}

export function text(value: string | boolean | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
