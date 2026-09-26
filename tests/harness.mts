/**
 * What every test suite needs. This lived in five copies (`run`), three
 * (`listen` and `close`) and three (the fake model server), and copies drift:
 * one suite got a cancellable stub, another did not.
 *
 * The databases deliberately stay per suite: test data belongs in tmp and
 * belongs apart. Only the tooling around it is shared.
 */
import http from 'node:http';

export type Check = (name: string, ok: boolean, detail?: string) => void;

/** One test: if it throws, that is a failed check and not a fallen suite. */
export function runner(check: Check) {
  return async (name: string, fn: () => void | Promise<void>): Promise<void> => {
    try { await fn(); check(name, true); }
    catch (err) { check(name, false, (err as Error).stack); }
  };
}

export async function listen(server: http.Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export interface FakeModelOptions {
  /** Delay per response, for cancellation and deadline tests. */
  slowMs?: number;
  /** Does this text produce an HTTP 400? For splitting embed batches. */
  poisonous?: (text: string) => boolean;
}

/**
 * An OpenAI-compatible model server that does just enough to run the app:
 * `/v1/models` and `/v1/embeddings` with vectors that sort by index, so a test
 * can verify that the wiring is right.
 */
export function fakeModel(options: FakeModelOptions = {}): http.Server {
  return http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/v1/models') {
      return void res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { input?: string[] };
      const input = parsed.input ?? [];
      if (options.poisonous && input.some(options.poisonous)) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: { message: 'input too long' } }));
      }
      const respond = () => res.end(JSON.stringify({
        data: input.map((text, index) => ({ index, embedding: [text.length % 7, 1, 0] })),
      }));
      if (options.slowMs) setTimeout(respond, options.slowMs);
      else respond();
    });
  });
}
