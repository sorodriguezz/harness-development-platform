// A block of text HDP owns inside a file that belongs to someone else: written between two
// marker lines, replaced in place, and removed without touching what surrounds it.
export interface BlockMarkers {
  /** Start of the line that opens the block. What follows on that line is a note for readers. */
  begin: string;
  /** The line that closes the block. */
  end: string;
}

export const MARKDOWN_BLOCK: BlockMarkers = { begin: '<!-- hdp:begin', end: '<!-- hdp:end -->' };
export const TOML_BLOCK: BlockMarkers = { begin: '# hdp:begin', end: '# hdp:end' };

interface Located {
  before: string[];
  after: string[];
}

function locate(content: string, markers: BlockMarkers): Located | undefined {
  const lines = content.split('\n');
  const start = lines.findIndex((line) => line.startsWith(markers.begin));
  if (start === -1) return undefined;
  const length = lines.slice(start).findIndex((line) => line.trim() === markers.end);
  // An opening line that is never closed is not a block of ours to replace.
  if (length === -1) return undefined;
  return { before: lines.slice(0, start), after: lines.slice(start + length + 1) };
}

export function hasBlock(content: string, markers: BlockMarkers): boolean {
  return locate(content, markers) !== undefined;
}

/** The content with the block in it: replaced where it was, or added at the end. */
export function withBlock(content: string | undefined, block: string, markers: BlockMarkers): string {
  const body = block.trimEnd().split('\n');
  const found = content === undefined ? undefined : locate(content, markers);
  if (found) return [...found.before, ...body, ...found.after].join('\n');
  const existing = (content ?? '').trimEnd();
  return `${existing ? `${existing}\n\n` : ''}${body.join('\n')}\n`;
}

/** The content without the block. Empty when the block was all there was. */
export function withoutBlock(content: string, markers: BlockMarkers): string {
  const found = locate(content, markers);
  if (!found) return content;
  const before = found.before.join('\n').trimEnd();
  const after = found.after.join('\n').replace(/^\n+/, '');
  if (!before) return after.trim() ? after : '';
  return after.trim() ? `${before}\n\n${after}` : `${before}\n`;
}
