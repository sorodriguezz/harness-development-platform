import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpClient } from './index.ts';

const SERVER = fileURLToPath(new URL('../../tests/support/fake-mcp-server.ts', import.meta.url));
const client = (env: Record<string, string> = {}, command = [process.execPath, SERVER]) =>
  new McpClient({ command, env: { PATH: process.env.PATH ?? '', ...env }, startupTimeoutMs: 5_000 });

describe('MCP client', () => {
  it('negotiates, lists every page, calls, and notices a changed tool list', async () => {
    const mcp = client({ FAKE_MCP_TOOLS: '600' });
    try {
      const tools = await mcp.listTools();
      assert.deepEqual([mcp.protocolVersion, mcp.serverInfo.name, tools.length], ['2025-06-18', 'fake', 610]);
      const echoed = await mcp.callTool('echo', { value: 'hi' });
      assert.equal(echoed.content?.[0]?.text, '{"echoed":"hi"}');
      assert.equal(mcp.toolsChanged, false);
      await mcp.callTool('admin_change_schema', {});
      assert.equal(mcp.toolsChanged, true);
      await mcp.listTools();
      assert.equal(mcp.toolsChanged, false);
      assert.equal((await mcp.callTool('nope', {})).isError, true);
    } finally {
      await mcp.close();
    }
  });

  it('refuses a server that speaks a protocol version it does not know', async () => {
    const mcp = client({ FAKE_MCP_PROTOCOL: '1999-01-01' });
    await assert.rejects(mcp.connect(), /speaks protocol 1999-01-01; supported: 2025-06-18/);
    assert.equal(mcp.connected, false);
  });

  it('reports a server that cannot start or that dies, and a call that takes too long', async () => {
    await assert.rejects(client({}, ['/nonexistent/mcp-server']).connect(), /could not start|ended/);
    const mcp = client();
    try {
      await assert.rejects(
        mcp.callTool('slow', { ms: 5_000 }, AbortSignal.timeout(200)),
        /timed out or was cancelled/,
      );
      assert.equal(
        (await mcp.callTool('echo', { value: 'still alive' })).isError,
        false,
        'a timeout does not break the connection',
      );
      await assert.rejects(mcp.callTool('create_ticket', { title: 'x', drop: true }), /the MCP server ended/);
    } finally {
      await mcp.close();
    }
  });
});
