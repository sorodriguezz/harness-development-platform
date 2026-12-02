// What must not be kept in memory or shown to an optimizer: credentials. A value that looks
// like one is replaced; the record that carried it is quarantined by whoever stores it.
const VALUES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
];
/** `password = hunter2`, `"apiKey": "…"`: the value after a name that says it is a secret. */
const ASSIGNMENT =
  /((?:secret|token|password|passwd|api[-_]?key|credential|private[-_]?key)\w*["']?\s*[:=]\s*)(["']?)([^\s"',;]{6,})\2/gi;

export const REDACTED = '[REDACTED]';

/** The text without what looks like a credential, and how many were found. */
export function redactSecrets(text: string): { text: string; found: number } {
  let found = 0;
  let result = text;
  for (const pattern of VALUES)
    result = result.replace(pattern, () => {
      found += 1;
      return REDACTED;
    });
  result = result.replace(ASSIGNMENT, (whole, prefix: string, quote: string, value: string) => {
    // A reference to where the secret lives (`env://NAME`) is not the secret.
    if (value === REDACTED || /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value)) return whole;
    // `tokens: 120000` is a count. A number is taken for a secret only after a name that says so.
    if (/^\d+$/.test(value) && !/secret|passw|key|credential/i.test(prefix)) return whole;
    found += 1;
    return `${prefix}${quote}${REDACTED}${quote}`;
  });
  return { text: result, found };
}
