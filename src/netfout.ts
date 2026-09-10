/**
 * Netwerkfouten leesbaar maken.
 *
 * `fetch` van Node meldt élk netwerkprobleem als "fetch failed" en stopt de
 * werkelijke oorzaak in `cause`. DNS die niet oplost, een certificaat dat niet
 * vertrouwd wordt en een dichte poort zien er dan identiek uit, terwijl ze om
 * heel verschillende ingrepen vragen.
 *
 * Deze module staat los omdat meerdere plekken hem nodig hebben. Hij woonde
 * nodig heeft. Dat was eerder niet zo: `describeFetchError` woonde in
 * `crawler.ts`, en daardoor gaven een dichte Ollama-poort en een onbestaande
 * host allebei hetzelfde nietszeggende "fetch failed".
 */
export function describeFetchError(err: Error): string {
  if (err.name === 'AbortError') return 'timeout';
  if (err.name === 'TimeoutError') return 'timeout (eigen deadline)';
  const cause = (err as { cause?: unknown }).cause;
  if (!(cause instanceof Error)) return err.message;
  const code = (cause as NodeJS.ErrnoException).code;
  return code ? `${err.message}: ${code} — ${cause.message}` : `${err.message}: ${cause.message}`;
}
