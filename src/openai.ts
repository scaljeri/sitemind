/**
 * De OpenAI-compatibele API, zoals vLLM, llama.cpp en TGI hem serveren:
 * `/v1/chat/completions` met SSE, `/v1/embeddings`, `/v1/models`.
 *
 * Drie dingen die anders zijn dan bij Ollama en die je makkelijk over het hoofd
 * ziet: de stroom is SSE (`data: {…}` met een `[DONE]`-sluitregel) in plaats van
 * NDJSON, het token staat in `choices[0].delta.content` in plaats van
 * `message.content`, en er is geen `keep_alive` of contextvenster per verzoek —
 * het model staat altijd geladen en `--max-model-len` ligt vast bij het starten
 * van de server.
 */
import type { ChatMessage, StreamSlot } from './model.js';
import { ModelError, IncompleteAnswerError, get, leesRegels, normalize, post, readJson } from './model.js';

/** De modellen die deze server serveert. Bij vLLM is dat er precies één. */
export async function listModels(host: string): Promise<string[]> {
  const data = (await readJson(await get(host, '/v1/models', 'openai'))) as {
    data?: { id?: string }[];
  };
  return (data.data ?? []).map((m) => m.id).filter((id): id is string => !!id);
}

export async function embed(host: string, model: string, input: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  const res = await post(host, '/v1/embeddings', { model, input }, 'openai', signal);
  const data = (await readJson(res, signal)) as { data?: { embedding?: number[]; index?: number }[] };
  const rows = data.data ?? [];
  if (rows.length !== input.length) {
    throw new ModelError(
      `De modelserver gaf ${rows.length} embeddings voor ${input.length} teksten.`,
      'Serveert deze server wel een embedding-model? Een server die voor generatie is gestart heeft geen /v1/embeddings.',
    );
  }
  // De OpenAI-vorm mag ze in willekeurige volgorde teruggeven; `index` is
  // leidend. Op volgorde vertrouwen koppelt stilzwijgend de verkeerde vector
  // aan het verkeerde fragment, en dat is van buiten niet te zien.
  const vectors: Float32Array[] = new Array(input.length);
  rows.forEach((row, i) => {
    const at = row.index ?? i;
    if (!Number.isInteger(at) || at < 0 || at >= input.length || vectors[at] || !row.embedding?.length || !row.embedding.every(Number.isFinite)) {
      throw new ModelError(`Embedding ${at} kwam zonder geldige, unieke vector terug.`);
    }
    vectors[at] = normalize(Float32Array.from(row.embedding));
  });
  // Dezelfde controle als de Ollama-kant. Hij ontbrak hier, terwijl de
  // embed-batcher teksten over itemgrenzen bundelt: een batch met afwijkende
  // dimensies kan dan over twee documenten verdeeld raken en per document
  // consistent lijken, waarna de controle in `indexPage` niets ziet.
  if (vectors.some((v) => v.length !== vectors[0]!.length)) {
    throw new ModelError('De modelserver gaf vectoren met verschillende dimensies binnen één batch.');
  }
  return vectors;
}

/** De kleinst mogelijke chat-aanroep: bewijst dat chatten werkt. */
export async function chatProbe(host: string, model: string): Promise<void> {
  await post(
    host,
    '/v1/chat/completions',
    { model, messages: [{ role: 'user', content: 'ok' }], max_tokens: 1, stream: false },
    'openai',
  );
}

export interface OpenAiChatOpties {
  host: string;
  model: string;
  temperature: number;
  maxTokens: number;
  /**
   * Gemma-achtige chat-templates kennen geen system-role en geven dan HTTP 400
   * vanuit de template. Staat dit aan, dan vouwen we de systeemtekst in de
   * eerste user-beurt in plaats van hem als eigen bericht te sturen.
   */
  vouwSysteem: boolean;
}

interface StreamChunk {
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number } | null;
  error?: { message?: string } | string;
}

/**
 * De system-role in de eerste user-beurt vouwen. Zonder dit weigert elke
 * template die geen system kent het hele verzoek, en de melding komt uit de
 * Jinja-template — daar is van buiten niets aan af te lezen.
 */
export function vouwSysteemIn(messages: ChatMessage[]): ChatMessage[] {
  const systeem = messages.filter((m) => m.role === 'system').map((m) => m.content);
  if (!systeem.length) return messages;
  const rest = messages.filter((m) => m.role !== 'system');
  const eerste = rest.findIndex((m) => m.role === 'user');
  const tekst = systeem.join('\n\n');
  if (eerste === -1) return [{ role: 'user', content: tekst }, ...rest];
  return rest.map((m, i) => (i === eerste ? { ...m, content: `${tekst}\n\n${m.content}` } : m));
}

/** Streamt de tokens van `/v1/chat/completions`; het laatste stukje vult `slot`. */
export async function* chatStream(
  opt: OpenAiChatOpties,
  messages: ChatMessage[],
  slot: StreamSlot,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const res = await post(
    opt.host,
    '/v1/chat/completions',
    {
      model: opt.model,
      messages: opt.vouwSysteem ? vouwSysteemIn(messages) : messages,
      stream: true,
      temperature: opt.temperature,
      // Zonder bovengrens praat een model dat geen EOS geeft door tot het
      // contextvenster vol is.
      max_tokens: opt.maxTokens,
      // Zonder dit komt er in een stream géén `usage` mee, en dan is de
      // afkapwaarschuwing die bij Ollama bestaat hier stilzwijgend weg.
      stream_options: { include_usage: true },
    },
    'openai',
    signal,
    // Streamend: zie `metDeadline` in model.ts.
    true,
  );
  if (!res.body) throw new ModelError('De modelserver gaf geen streaming body terug.');

  for await (const line of leesRegels(res.body, signal)) {
    const trimmed = line.trim();
    // SSE kent ook lege regels (recordscheiding) en commentaar (`: keepalive`).
    if (!trimmed || trimmed.startsWith(':')) continue;
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') {
      if (!slot.reden) throw new IncompleteAnswerError('missing finish_reason');
      return;
    }

    let parsed: StreamChunk;
    try {
      parsed = JSON.parse(payload) as StreamChunk;
    } catch {
      throw new ModelError(`Onverwacht antwoord van de modelserver: ${payload.slice(0, 200)}`);
    }
    if (parsed.error) {
      throw new ModelError(
        typeof parsed.error === 'string' ? parsed.error : (parsed.error.message ?? 'onbekende fout'),
      );
    }
    // `usage` komt in een eigen slotstukje zónder choices; `finish_reason` juist
    // op het laatste stukje mét choices. Allebei onthouden, niet returnen: pas
    // `[DONE]` sluit de stroom af.
    if (parsed.usage?.prompt_tokens) slot.promptTokens = parsed.usage.prompt_tokens;
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) slot.reden = choice.finish_reason;
    const token = choice?.delta?.content;
    if (token) yield token;
  }
  throw new IncompleteAnswerError('stream ended before [DONE]');
}
