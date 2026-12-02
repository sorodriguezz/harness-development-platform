// A local server that answers as the Claude API documents (version 2026-10-21): token
// counting and streamed messages, the errors it returns and the usage it reports. It lets
// the `anthropic-api` adapter be tested without a key, a network or a token spent.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_API_KEY = 'sk-ant-test-0000000000000000';

/** One token per word or punctuation mark. Counting and usage agree, as they should. */
export const fakeTokens = (text: string): number =>
  text.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)?.length ?? 0;

interface MessageBody {
  model?: string;
  max_tokens?: number;
  stream?: boolean;
  system?: string;
  messages?: { role: string; content: string }[];
  output_config?: { effort?: string };
  [key: string]: unknown;
}

export interface FakeApiBehaviour {
  /** What the model answers. Default: an acknowledgement. */
  respond: (body: MessageBody) => string;
  /** Answer every request with this status and error. */
  fail?: { status: number; type: string; message: string };
  /** Tokens the count is off by, against what the message then uses. */
  countOffset: number;
  /** Stop after sending this many pieces of text, without ending the message. */
  hangAfterChunks?: number;
  /** Report an error in the middle of the stream. */
  errorAfterChunks?: number;
  /** End the stream without `message_stop`. */
  cutShort?: boolean;
  /** Leave the input tokens out of the usage. */
  omitUsage?: boolean;
  /** The provider declines the request. */
  refusal?: boolean;
  /** Tokens of thinking, counted in the output. */
  thinkingTokens: number;
  /** A count that is not in the documented shape. */
  malformedCount?: boolean;
}

export interface FakeApiRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: MessageBody;
  /** The client closed the connection before the answer ended. */
  aborted: boolean;
}

export interface FakeAnthropicApi {
  url: string;
  requests: FakeApiRequest[];
  behaviour: FakeApiBehaviour;
  /** Requests to `/v1/messages`: the ones that are inferences. */
  inferences(): FakeApiRequest[];
  close(): Promise<void>;
}

const inputOf = (body: MessageBody) =>
  fakeTokens(body.system ?? '') +
  (body.messages ?? []).reduce((sum, item) => sum + fakeTokens(item.content), 0);

function truncate(text: string, maxTokens: number): { text: string; truncated: boolean } {
  let count = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)) {
    count += 1;
    if (count > maxTokens) return { text: text.slice(0, match.index).trimEnd(), truncated: true };
  }
  return { text, truncated: false };
}

function fail(response: ServerResponse, status: number, type: string, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ type: 'error', error: { type, message }, request_id: 'req_fake' }));
}

async function read(request: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of request) text += chunk;
  return text;
}

export async function startFakeAnthropicApi(
  overrides: Partial<FakeApiBehaviour> = {},
): Promise<FakeAnthropicApi> {
  const behaviour: FakeApiBehaviour = {
    respond: (body) => `ack ${inputOf(body)} input tokens`,
    countOffset: 0,
    thinkingTokens: 0,
    ...overrides,
  };
  const requests: FakeApiRequest[] = [];

  const server = createServer(async (request, response) => {
    let body: MessageBody;
    try {
      body = JSON.parse(await read(request)) as MessageBody;
    } catch {
      return fail(response, 400, 'invalid_request_error', 'the body is not JSON');
    }
    const entry: FakeApiRequest = { path: request.url ?? '', headers: request.headers, body, aborted: false };
    requests.push(entry);
    response.on('close', () => {
      if (!response.writableFinished) entry.aborted = true;
    });

    if (request.method !== 'POST') return fail(response, 404, 'not_found_error', 'unknown endpoint');
    if (request.headers['x-api-key'] !== FAKE_API_KEY)
      return fail(response, 401, 'authentication_error', 'invalid x-api-key');
    if (request.headers['anthropic-version'] !== '2026-10-21')
      return fail(response, 400, 'invalid_request_error', 'anthropic-version: unsupported version');
    if (behaviour.fail)
      return fail(response, behaviour.fail.status, behaviour.fail.type, behaviour.fail.message);
    if (!body.model || !Array.isArray(body.messages) || body.messages.length === 0)
      return fail(response, 400, 'invalid_request_error', 'model and messages are required');
    for (const removed of ['temperature', 'top_p', 'top_k'])
      if (removed in body) return fail(response, 400, 'invalid_request_error', `${removed}: not supported`);

    if (request.url === '/v1/messages/count_tokens') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          behaviour.malformedCount
            ? { tokens: inputOf(body) }
            : { input_tokens: inputOf(body) - behaviour.countOffset },
        ),
      );
      return;
    }
    if (request.url !== '/v1/messages') return fail(response, 404, 'not_found_error', 'unknown endpoint');
    if (!Number.isInteger(body.max_tokens) || (body.max_tokens ?? 0) < 1)
      return fail(response, 400, 'invalid_request_error', 'max_tokens: must be a positive integer');
    if (body.stream !== true)
      return fail(response, 400, 'invalid_request_error', 'this server only answers streamed requests');

    const maxTokens = body.max_tokens as number;
    const thinking = Math.min(behaviour.thinkingTokens, maxTokens);
    const { text, truncated } = truncate(
      behaviour.refusal ? '' : behaviour.respond(body),
      maxTokens - thinking,
    );
    const outputTokens = thinking + fakeTokens(text);
    const send = (event: string, data: Record<string, unknown>) =>
      response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);

    response.writeHead(200, { 'content-type': 'text/event-stream' });
    send('message_start', {
      message: {
        id: 'msg_fake',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        usage: {
          ...(behaviour.omitUsage ? {} : { input_tokens: inputOf(body) }),
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 1,
        },
      },
    });
    send('ping', {});
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    // Pieces that do not end where words or events do: the client has to put them together.
    const pieces = text.match(/[\s\S]{1,7}/g) ?? [];
    for (const [index, piece] of pieces.entries()) {
      if (behaviour.hangAfterChunks !== undefined && index >= behaviour.hangAfterChunks) return;
      if (behaviour.errorAfterChunks !== undefined && index >= behaviour.errorAfterChunks) {
        response.end(
          `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`,
        );
        return;
      }
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } });
    }
    if (behaviour.hangAfterChunks !== undefined) return;
    send('content_block_stop', { index: 0 });
    send('message_delta', {
      delta: { stop_reason: behaviour.refusal ? 'refusal' : truncated ? 'max_tokens' : 'end_turn' },
      usage: {
        output_tokens: outputTokens,
        ...(thinking ? { output_tokens_details: { thinking_tokens: thinking } } : {}),
      },
    });
    if (!behaviour.cutShort) send('message_stop', {});
    response.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    behaviour,
    inferences: () => requests.filter((request) => request.path === '/v1/messages'),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
