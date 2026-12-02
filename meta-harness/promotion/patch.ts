// Writing a promoted candidate into harness.yaml. The file is the person's: its comments and
// the order of its keys are kept, and only what the candidate changes is touched.
import { type Document, isMap, isScalar, parse, parseDocument, stringify } from 'yaml';
import { HdpError } from '../../core/contracts/index.ts';

const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function apply(document: Document, patch: Record<string, unknown>, path: string[]): void {
  for (const [key, value] of Object.entries(patch)) {
    const at = [...path, key];
    const existing = document.getIn(at, true);
    if (value === null) {
      if (document.hasIn(at)) document.deleteIn(at);
    } else if (isPlain(value) && isMap(existing)) apply(document, value, at);
    // A value in place of a value: the node stays, with the comment written next to it.
    else if (isScalar(existing) && typeof value !== 'object') existing.value = value;
    else document.setIn(at, document.createNode(value));
  }
}

/** The content of a harness.yaml text. No text, or an empty one: everything is a default. */
export function harnessContent(text: string | undefined): Record<string, unknown> {
  let content: unknown;
  try {
    content = text === undefined ? undefined : parse(text);
  } catch (error) {
    throw new HdpError('invalid-config', 'harness.yaml cannot be read', {
      issues: [(error as Error).message],
    });
  }
  if (content === undefined || content === null) return {};
  if (!isPlain(content)) throw new HdpError('invalid-config', 'harness.yaml is not a mapping of sections');
  return content;
}

/**
 * `text` with the changes of `patch`: keys are merged, `null` removes one, a list replaces a
 * list. The same rules as `mergePatch`, applied to the text instead of to its content.
 */
export function patchHarnessText(text: string | undefined, patch: Record<string, unknown>): string {
  if (Object.keys(harnessContent(text)).length === 0 || text === undefined) {
    const document = parseDocument('{}\n');
    apply(document, patch, []);
    return stringify(document.toJS());
  }
  const document = parseDocument(text);
  if (document.errors.length > 0)
    throw new HdpError('invalid-config', 'harness.yaml cannot be read', {
      issues: document.errors.map((error) => error.message),
    });
  apply(document, patch, []);
  // Lists written as `[a, b]` stay as they were written, with or without inner spaces.
  const options = { flowCollectionPadding: /[[{] \S/.test(text) };
  // A comment that closes the file is written back after an empty line; where the file had
  // none, it is put back as it was.
  const closing = document.comment;
  if (!closing || /\n[ \t]*\n(?:[ \t]*#[^\n]*\n?)+$/.test(text)) return document.toString(options);
  document.comment = null;
  const lines = closing.split('\n').map((line) => `#${line}`);
  return `${document.toString(options)}${lines.join('\n')}\n`;
}
