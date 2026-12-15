import { once } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  SSE_WRITE_TIMEOUT_MS, abortOnClose, mayHeartbeat, sseAfterWrite, sseComment, sseFrame, tokenCoalescer,
} from './request.js';

/** How often a stream sends a keepalive comment; see `/api/ask` for why. */
const HEARTBEAT_MS = 15_000;

/** The response socket also closes if the request body had already been fully received. */
export function clientAbort(req: FastifyRequest, reply: FastifyReply): AbortController {
  const abort = new AbortController();
  req.raw.once('aborted', () => abort.abort());
  reply.raw.once('close', () => { if (abortOnClose(reply.raw.writableFinished)) abort.abort(); });
  return abort;
}

export type SseStream = ReturnType<typeof openSse>;

/** `writeTimeoutMs` exists for tests; the routes use the default. */
export function openSse(reply: FastifyReply, writeTimeoutMs = SSE_WRITE_TIMEOUT_MS) {
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive', 'x-accel-buffering': 'no',
  });
  const closed = new AbortController();
  reply.raw.once('close', () => closed.abort());
  const frames = {
    async send(event: string, data: unknown) {
      closed.signal.throwIfAborted();
      if (sseAfterWrite(reply.raw.write(sseFrame(event, data))) === 'wait') {
        // Waiting for `drain` with *only* the close signal meant: waiting
        // until the OS gives up on the TCP connection. A consumer that does
        // not read (a sleeping mobile tab, a proxy that hangs, TCP
        // zero-window) thereby kept one of the two answer slots occupied for
        // hours, and the heartbeat did not even notice because it skips the
        // write as soon as `writableNeedDrain` is set. A client that does not
        // read is indistinguishable from a dead connection, so treat it as one.
        try {
          await once(reply.raw, 'drain', {
            signal: AbortSignal.any([closed.signal, AbortSignal.timeout(writeTimeoutMs)]),
          });
        } catch (err) {
          // `destroy()` is needed: only after that does `close` fire, and only
          // *then* does `clientAbort` stop the work still hanging behind this stream.
          // `close` fires on a later tick, so a caller's catch sees this error
          // before its abort signal does: it has to check `reply.raw.destroyed`.
          reply.raw.destroy();
          throw err;
        }
      }
    },
  };
  // Tokens that arrive in one tick leave as one frame; see `tokenCoalescer`.
  const tokens = tokenCoalescer((text) => frames.send('token', { text }));
  const stream = {
    /** Any other event first flushes the tokens before it, to keep the order. */
    async send(event: string, data: unknown) {
      await tokens.flush();
      await frames.send(event, data);
    },
    token: tokens.push,
    comment(text: string) {
      if (mayHeartbeat(closed.signal.aborted, reply.raw.writableNeedDrain)) reply.raw.write(sseComment(text));
    },
    /** A keepalive comment every 15 s; returns the function that stops it. */
    heartbeat(): () => void {
      const timer = setInterval(() => stream.comment('keepalive'), HEARTBEAT_MS);
      return () => clearInterval(timer);
    },
    end() { if (!reply.raw.destroyed) reply.raw.end(); },
  };
  return stream;
}
