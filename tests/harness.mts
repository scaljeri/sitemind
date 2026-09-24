/**
 * Wat elke testsuite nodig heeft. Stond in vijf kopieën (`run`), drie (`listen`
 * en `close`) en drie (de nagemaakte modelserver), en dan lopen ze uiteen: de
 * ene suite kreeg een annuleerbare stub, de andere niet.
 *
 * De databases blijven bewust per suite: testdata hoort in tmp en gescheiden.
 * Alleen het gereedschap eromheen is gedeeld.
 */
import http from 'node:http';

export type Check = (name: string, ok: boolean, detail?: string) => void;

/** Eén test: gooit hij, dan is dat een gefaalde check en geen gevallen suite. */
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

export interface FakeModelOpties {
  /** Vertraging per antwoord, voor annulerings- en deadlinetests. */
  traagMs?: number;
  /** Levert deze tekst een HTTP 400 op? Voor het splitsen van embed-batches. */
  giftig?: (text: string) => boolean;
}

/**
 * Een OpenAI-compatibele modelserver die genoeg doet om de app te laten
 * draaien: `/v1/models` en `/v1/embeddings` met vectoren die op index
 * sorteerbaar zijn, zodat een test kan controleren dat de koppeling klopt.
 */
export function fakeModel(opties: FakeModelOpties = {}): http.Server {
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
      if (opties.giftig && input.some(opties.giftig)) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: { message: 'input too long' } }));
      }
      const antwoord = () => res.end(JSON.stringify({
        data: input.map((text, index) => ({ index, embedding: [text.length % 7, 1, 0] })),
      }));
      if (opties.traagMs) setTimeout(antwoord, opties.traagMs);
      else antwoord();
    });
  });
}
