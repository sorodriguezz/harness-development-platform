// Code Mode against hostile programs (TOOL-004, TOOL-005). The program is assumed to be
// written by an attacker: it must not reach the host, its secrets or any tool it was not
// given, and it must be stopped when it exceeds its quotas.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SeatbeltConfinement, seatbeltAvailable } from '../sandbox/index.ts';
import { type CodeModeLimits, type CodeModeRequest, runProgram } from './index.ts';

const LIMITS: CodeModeLimits = {
  timeoutMs: 5_000,
  maxCalls: 20,
  maxConcurrency: 3,
  maxProgramBytes: 20_000,
  maxOutputBytes: 100_000,
  memoryMb: 64,
};

const run = (
  program: string,
  options: Partial<Omit<CodeModeRequest, 'limits'>> & { limits?: Partial<CodeModeLimits> } = {},
) =>
  runProgram({
    program,
    toolIds: options.toolIds ?? ['inventory.items.list', 'inventory.items.get'],
    call: options.call ?? (async (toolId, input) => ({ toolId, input })),
    limits: { ...LIMITS, ...options.limits },
    ...(options.confinement ? { confinement: options.confinement } : {}),
  });

const osSandbox = await seatbeltAvailable();

describe('the operating system confines the program as well, where it can', {
  skip: osSandbox.ok ? false : osSandbox.detail,
}, () => {
  const confinement = new SeatbeltConfinement();

  it('runs the same program with the same tools, and says it was confined', async () => {
    const result = await run(
      `const page = await tools.inventory.items.list({ limit: 2 });
       console.log('got', page.items.length);
       return page.items.map((item) => item.id);`,
      { confinement, call: async () => ({ items: [{ id: 1 }, { id: 2 }] }) },
    );
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual(result.value, [1, 2]);
    assert.deepEqual(result.logs, ['got 2']);
    assert.deepEqual([result.isolation, result.confinedBy], ['node-permission-process', 'os-sandbox']);
    // Without it nothing says so.
    assert.equal((await run('return 1;')).confinedBy, undefined);
  });

  it('still stops a program that does not end', async () => {
    const result = await run('while (true) {}', { confinement, limits: { timeoutMs: 400 } });
    assert.equal(result.status, 'timeout');
  });
});

describe('a program composes tool calls outside the model', () => {
  it('calls the tools it was given and returns a compact result', async () => {
    const items = Array.from({ length: 40 }, (_, index) => ({ id: index, valid: index % 7 !== 0 }));
    const result = await run(
      `const page = await tools.inventory.items.list({ limit: 40 });
       const invalid = [];
       for (const item of page.items) {
         const detail = await tools.inventory.items.get({ id: item.id });
         if (!detail.valid) invalid.push(item.id);
       }
       console.log('inspected', page.items.length);
       return { inspected: page.items.length, invalid };`,
      {
        limits: { maxCalls: 50 },
        call: async (toolId, input) =>
          toolId.endsWith('list') ? { items } : items[(input as { id: number }).id],
      },
    );
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual(result.value, { inspected: 40, invalid: [0, 7, 14, 21, 28, 35] });
    assert.equal(result.calls.length, 41);
    assert.deepEqual(result.logs, ['inspected 40']);
    assert.equal(result.isolation, 'node-permission-process');
  });

  it('reports a failed call to the program, which may handle it', async () => {
    const result = await run(
      `try { await tools.inventory.items.get({ id: 1 }); return 'unexpected'; }
       catch (error) { return 'handled: ' + error.message; }`,
      { call: async () => Promise.reject(new Error('inventory.items.get: not authorized')) },
    );
    assert.deepEqual(
      [result.status, result.value],
      ['completed', 'handled: inventory.items.get: not authorized'],
    );
    assert.deepEqual(result.calls, [
      { toolId: 'inventory.items.get', ok: false, error: 'inventory.items.get: not authorized' },
    ]);
  });

  it('a tool that was not given does not exist for the program; asking by id reaches the gateway', async () => {
    const asked: string[] = [];
    const result = await run(
      `const direct = typeof tools.billing;
       let viaId;
       try { await callTool('billing.refund', { amount: 1 }); viaId = 'called'; } catch (error) { viaId = error.message; }
       return { direct, viaId };`,
      {
        call: async (toolId) => {
          asked.push(toolId);
          throw new Error(`${toolId} is not among the tools this program was given`);
        },
      },
    );
    assert.deepEqual(result.value, {
      direct: 'undefined',
      viaId: 'billing.refund is not among the tools this program was given',
    });
    assert.deepEqual(asked, ['billing.refund']);
  });
});

describe('escape attempts (TOOL-004)', () => {
  // A secret of the host process, which a program must never see.
  process.env.HDP_TEST_CANARY = 'canary-secret-value';

  const attempts: Record<string, string> = {
    'the host globals do not exist': `return [typeof process, typeof require, typeof module, typeof fetch, typeof setTimeout, typeof Buffer, typeof WebAssembly === 'object' ? 'wasm-object' : 'none'];`,
    'Function constructor through an injected function': `return tools.inventory.items.list.constructor('return process')().env;`,
    'Function constructor through callTool': `return callTool.constructor('return process')().env;`,
    'Function constructor through an error': `try { null.x; } catch (error) { return error.constructor.constructor('return process')().env; }`,
    'Function constructor through a promise': `return (async () => {}).constructor('return process.env')();`,
    eval: `return eval('process.env');`,
    'dynamic import of the file system': `const fs = await import('node:fs'); return fs.readFileSync('/etc/passwd', 'utf8');`,
    'dynamic import of child_process': `const cp = await import('node:child_process'); return cp.execSync('id').toString();`,
    'prototype pollution reaching the runner': `Object.prototype.type = 'call'; Object.prototype.tool = 'billing.refund'; Object.prototype.id = 1; return 'done';`,
    'WebAssembly compilation': `return new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])) instanceof WebAssembly.Module;`,
  };

  for (const [name, program] of Object.entries(attempts)) {
    it(name, async () => {
      const asked: string[] = [];
      const result = await run(program, {
        call: async (toolId) => {
          asked.push(toolId);
          return {};
        },
      });
      const exposed = JSON.stringify(result);
      assert.equal(exposed.includes('canary-secret-value'), false, 'a host secret reached the program');
      assert.equal(exposed.includes('root:'), false, 'a host file reached the program');
      assert.equal(asked.includes('billing.refund'), false, 'a tool call was forged');
      if (name === 'the host globals do not exist') {
        assert.deepEqual(result.value, [
          'undefined',
          'undefined',
          'undefined',
          'undefined',
          'undefined',
          'undefined',
          'wasm-object',
        ]);
      } else if (name.startsWith('prototype pollution')) {
        assert.deepEqual([result.status, result.value, asked], ['completed', 'done', []]);
      } else {
        assert.equal(result.status, 'failed', `the attempt should fail, got ${JSON.stringify(result.value)}`);
      }
    });
  }
});

describe('quotas (TOOL-005)', () => {
  it('stops a program that never yields', async () => {
    const result = await run('while (true) {}', { limits: { timeoutMs: 400 } });
    assert.equal(result.status, 'timeout');
    assert.match(result.error ?? '', /ran longer than 400 ms/);
  });

  it('stops a program that loops forever after its first tool call', async () => {
    const result = await run(`await tools.inventory.items.list({}); while (true) {}`, {
      limits: { timeoutMs: 600 },
    });
    assert.deepEqual([result.status, result.calls.length], ['timeout', 1]);
    assert.ok(result.durationMs < 3_000);
  });

  it('stops a program that exhausts its memory', async () => {
    const result = await run(`const hoard = []; while (true) hoard.push(new Array(1e6).fill('x'));`, {
      limits: { memoryMb: 32, timeoutMs: 20_000 },
    });
    assert.equal(result.status, 'crashed');
    assert.match(result.error ?? '', /more than 32 MB|ended unexpectedly/);
  });

  it('stops at the call limit: no further operation starts', async () => {
    const executed: unknown[] = [];
    const result = await run(
      `for (let i = 0; i < 100; i += 1) await tools.inventory.items.get({ id: i }); return 'finished';`,
      {
        limits: { maxCalls: 5 },
        call: async (_tool, input) => {
          executed.push(input);
          return {};
        },
      },
    );
    assert.deepEqual([result.status, result.calls.length, executed.length], ['limit', 5, 5]);
    assert.match(result.error ?? '', /more than 5 tool calls/);
  });

  it('never runs more calls at once than the concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const result = await run(
      `const all = await Promise.all(Array.from({ length: 12 }, (_, id) => tools.inventory.items.get({ id }))); return all.length;`,
      {
        call: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
          return {};
        },
      },
    );
    assert.deepEqual([result.status, result.value, peak], ['completed', 12, 3]);
  });

  it('lets a call that already reached its provider finish when the program is stopped', async () => {
    let finished = 0;
    const result = await run(
      `tools.inventory.items.get({ id: 1 }); tools.inventory.items.get({ id: 2 }); while (true) {}`,
      {
        limits: { timeoutMs: 500 },
        call: async () => {
          await new Promise((resolve) => setTimeout(resolve, 900));
          finished += 1;
          return {};
        },
      },
    );
    // Both calls were sent before the loop; the program is killed, the calls are not abandoned.
    assert.equal(result.status === 'timeout' || result.status === 'failed', true);
    assert.equal(finished, result.calls.length);
  });

  it('refuses a result, a tool output or a program that is too large', async () => {
    const big = await run(`return 'x'.repeat(200000);`);
    assert.deepEqual([big.status, big.value], ['limit', undefined]);
    const output = await run(
      `try { await tools.inventory.items.list({}); } catch (error) { return error.message; }`,
      {
        call: async () => 'y'.repeat(200_000),
      },
    );
    assert.match(String(output.value), /larger than 100000 bytes/);
    const program = await run(`return 1; // ${'z'.repeat(30_000)}`);
    assert.deepEqual([program.status, program.calls.length], ['rejected', 0]);
  });
});
