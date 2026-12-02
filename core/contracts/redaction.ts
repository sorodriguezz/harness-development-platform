// What must not be kept in memory or shown to an optimizer: credentials. A value that looks
// like one is replaced; the record that carried it is quarantined by whoever stores it.
//
// One table for everything that looks for credentials: what is kept in memory, what an
// optimizer is shown, what the journal carries, and the files of a skill, a pack or a plugin.

/** Values that are credentials by their shape, and what each one is. Matched within a line. */
export const CREDENTIAL_VALUES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}/, 'an API key'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, 'a GitLab token'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'a package registry token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/, 'a bearer token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, 'a signed token'],
];

/** A name that says its value is a secret. */
export const SECRET_NAME = /(?:secret|token|password|passwd|api[-_]?key|credential|private[-_]?key)/i;

/** A reference to a secret kept somewhere else, e.g. `env://NAME` or `vault://path`. */
export const SECRET_REFERENCE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;

const VALUES: RegExp[] = [
  // A private key is removed whole, not only the line that opens it.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  ...CREDENTIAL_VALUES.slice(1).map(([pattern]) => new RegExp(pattern.source, 'g')),
];
/** `password = hunter2`, `"apiKey": "…"`: the value after a name that says it is a secret. */
const ASSIGNMENT = new RegExp(`(${SECRET_NAME.source}\\w*["']?\\s*[:=]\\s*)(["']?)([^\\s"',;]{6,})\\2`, 'gi');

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
    if (value === REDACTED || SECRET_REFERENCE.test(value)) return whole;
    // `tokens: 120000` is a count. A number is taken for a secret only after a name that says so.
    if (/^\d+$/.test(value) && !/secret|passw|key|credential/i.test(prefix)) return whole;
    found += 1;
    return `${prefix}${quote}${REDACTED}${quote}`;
  });
  return { text: result, found };
}
