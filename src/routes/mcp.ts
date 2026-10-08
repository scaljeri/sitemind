import type { FastifyInstance } from 'fastify';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { createMcpServer } from '../mcp.js';
import { clientAbort } from '../sse.js';
import type { AppContext } from './context.js';
import { visibleFor } from './auth.js';

/**
 * `POST /mcp`, registered on the `scope` of `machineRoutes` — only when there
 * is a read token or an OAuth provider (`mcpEnabled`). The credential is
 * checked in that scope's `onRequest` hook, ahead of the body.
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
    // The visible sources of whoever holds this token, fixed for the request.
    const visible = visibleFor(cfg, ctx.auth, req);
    const mcp = createMcpServer({ cfg, store, searchWorker, questions, signal: abort.signal, visible });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on('close', () => void transport.close());
    await mcp.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
}
