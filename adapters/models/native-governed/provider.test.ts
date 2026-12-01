import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countTokens, NativeGovernedProvider } from './provider.ts';

const signal = () => new AbortController().signal;
const request = { prompt: 'one two three', maxOutputTokens: 5, timeoutMs: 1_000 };

describe('native-governed provider', () => {
  it('counts tokens deterministically: one per word or punctuation mark', () => {
    assert.equal(countTokens('fix the bug, please!'), 6);
    assert.equal(countTokens(''), 0);
    assert.equal(countTokens('  spaced   out  '), 2);
  });

  it('reports exactly what it consumed and never exceeds the output limit', async () => {
    const provider = new NativeGovernedProvider({ respond: 'a b c d e f g h' });
    const response = await provider.invoke(request, signal());
    assert.equal(response.text, 'a b c d e');
    assert.deepEqual(
      [
        response.usage.tokens.totalInputTokens,
        response.usage.tokens.outputTokens,
        response.usage.tokens.totalTokens,
      ],
      [3, 5, 8],
    );
    assert.equal(provider.countInputTokens(request), response.usage.tokens.totalInputTokens);
  });

  it('returns a response that fits the limit exactly as written', async () => {
    const reply = '{"category": "bugfix", "tier": 2}';
    const provider = new NativeGovernedProvider({ respond: reply });
    const response = await provider.invoke({ ...request, maxOutputTokens: 100 }, signal());
    assert.equal(response.text, reply);
    assert.deepEqual(JSON.parse(response.text), { category: 'bugfix', tier: 2 });
  });

  it('is deterministic: the same request always yields the same usage', async () => {
    const provider = new NativeGovernedProvider();
    const first = await provider.invoke(request, signal());
    const second = await provider.invoke(request, signal());
    assert.deepEqual(first.usage.tokens, second.usage.tokens);
    assert.equal(first.text, second.text);
  });
});
