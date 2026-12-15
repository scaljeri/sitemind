/**
 * Making network errors readable.
 *
 * Node's `fetch` reports every network problem as "fetch failed" and puts the
 * actual cause in `cause`. DNS that does not resolve, a certificate that is not
 * trusted and a closed port then look identical, while they call for very
 * different interventions.
 *
 * This module stands on its own because several places need it. That was not
 * always so: `describeFetchError` lived in `crawler.ts`, and because of that a
 * closed Ollama port and a non-existent host both gave the same meaningless
 * "fetch failed".
 */
export function describeFetchError(err: Error): string {
  if (err.name === 'AbortError') return 'timeout';
  if (err.name === 'TimeoutError') return 'timeout (own deadline)';
  const cause = (err as { cause?: unknown }).cause;
  if (!(cause instanceof Error)) return err.message;
  const code = (cause as NodeJS.ErrnoException).code;
  return code ? `${err.message}: ${code} — ${cause.message}` : `${err.message}: ${cause.message}`;
}
