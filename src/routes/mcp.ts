import type { FastifyInstance } from 'fastify';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { createMcpServer } from '../mcp.js';
import { SECURITY_HEADERS } from '../request.js';
import { clientAbort } from '../sse.js';
import type { AppContext } from './context.js';

/**
 * `POST /mcp`, registered on the `scope` of `machineRoutes` — only when there
 * is a read token. The token is checked in that scope's `onRequest` hook, ahead
 * of the body.
 */
export function registerMcpRoute(
  scope: FastifyInstance,
  ctx: AppContext,
  withBody: { bodyLimit: number },
): void {
  const { cfg, store, searchWorker, questions } = ctx;
  // Stateless: a transport per request, `sessionIdGenerator: undefined`. A
  // proxy that knows nothing about sessions is enough for that, and so is a
  // restart between two calls.
  scope.post('/mcp', withBody, async (req, reply) => {
    // A server *per request*, not one shared instance. `Protocol.connect`
    // stores the transport on the server it is called on, and closing one
    // transport runs `_onclose()`, which aborts every handler that instance
    // is running. With one shared server a quick `sitemind_list_sources` finishing
    // beside a slow `search` killed the search: no response was ever written
    // and the client hung until its own timeout.
    const abort = clientAbort(req, reply);
    const mcp = createMcpServer({ cfg, store, searchWorker, questions, signal: abort.signal });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on('close', () => void transport.close());
    // The transport writes on the raw response, so Fastify's `onSend` — where
    // the `securityHeaders` plugin sets these — never runs for a tool answer.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.raw.setHeader(name, value);
    await mcp.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
}
