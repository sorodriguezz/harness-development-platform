import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CREDENTIAL_VALUES, REDACTED, redactSecrets, SECRET_NAME, SECRET_REFERENCE } from './redaction.ts';

const SAMPLES: Record<string, string> = {
  'a private key': '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----',
  'an API key': 'sk-live-0123456789abcdefghijklmn',
  'a GitHub token': 'ghp_0123456789abcdefghijABCDEFGHIJ',
  'a GitLab token': 'glpat-0123456789abcdefghij',
  'a package registry token': `npm_${'a1B2'.repeat(9)}`,
  'a Slack token': 'xoxb-1234567890-abcdef',
  'an AWS access key id': 'AKIAIOSFODNN7EXAMPLE',
  'a Google API key': `AIza${'x'.repeat(35)}`,
  'a bearer token': 'Bearer abcdefghijklmnopqrstuvwxyz012345',
  'a signed token': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
};

describe('one table says what a credential looks like', () => {
  it('has a sample for every kind, and every kind is removed from text', () => {
    assert.deepEqual(CREDENTIAL_VALUES.map(([, why]) => why).sort(), Object.keys(SAMPLES).sort());
    for (const [pattern, why] of CREDENTIAL_VALUES) {
      const sample = SAMPLES[why] as string;
      assert.ok(pattern.test(sample), why);
      const result = redactSecrets(`before ${sample} after`);
      assert.equal(result.found, 1, why);
      assert.equal(result.text, `before ${REDACTED} after`, why);
    }
  });

  it('removes a value after a name that says it is a secret, and leaves references and counts', () => {
    assert.deepEqual(redactSecrets('password = hunter22'), { text: `password = ${REDACTED}`, found: 1 });
    assert.deepEqual(redactSecrets('"apiKey": "abcdef123"'), { text: `"apiKey": "${REDACTED}"`, found: 1 });
    for (const text of ['token: env://GITHUB_TOKEN', 'tokens: 120000', 'the secret of good tests', ''])
      assert.deepEqual(redactSecrets(text), { text, found: 0 }, text);
    // Redacting what is already redacted finds nothing more.
    const once = redactSecrets(`apiKey=${SAMPLES['an API key']} and ${SAMPLES['a GitHub token']}`);
    assert.equal(once.found, 2);
    assert.deepEqual(redactSecrets(once.text), { text: once.text, found: 0 });
  });

  it('shares the names and the references with whoever scans files', () => {
    for (const name of ['clientSecret', 'API_KEY', 'api-key', 'password', 'privateKey', 'access_token'])
      assert.ok(SECRET_NAME.test(name), name);
    assert.ok(!SECRET_NAME.test('timeout'));
    assert.ok(SECRET_REFERENCE.test('env://NAME'));
    assert.ok(SECRET_REFERENCE.test('vault://kv/path'));
    assert.ok(!SECRET_REFERENCE.test('hunter2'));
  });
});
