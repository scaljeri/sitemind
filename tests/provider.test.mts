/**
 * `src/provider.ts`, `src/model.ts` and `src/openai.ts` against stub model servers,
 * and `src/neterror.ts`.
 */
import http from 'node:http';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { HostLine, ModelError, postJson, withDeadline } from '../src/model.js';
import { describeFetchError } from '../src/neterror.js';
import { checkedTest, baseConfig, close, closedPort, listen } from './helpers.mjs';

/**
 * Two protocols on one seam. The pitfall is that Ollama also serves an
 * OpenAI-compatible layer on `/v1`: if detection guesses "openai" there,
 * nothing breaks — only `keep_alive` and the capabilities that decide
 * `think: false` disappear, and nobody notices that.
 */
checkedTest('Protocol and model discovery', async (check) => {
  let lastChat = '';
  const asOllama = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/api/version') return void res.end(JSON.stringify({ version: '0.5.0' }));
    if (url === '/api/tags') {
      return void res.end(
        JSON.stringify({ models: [
          { name: 'gemma:2b', capabilities: ['completion'] },
          { name: 'thinker:8b', capabilities: ['completion', 'thinking'] },
          { name: 'bge-m3' },
        ] }),
      );
    }
    if (url === '/api/chat') {
      lastChat = '';
      req.on('data', (c) => (lastChat += c));
      return void req.on('end', () => {
        res.setHeader('content-type', 'application/x-ndjson');
        res.end(`${JSON.stringify({ message: { content: 'ok' }, done: true, done_reason: 'stop' })}\n`);
      });
    }
    // Ollama serves this one as well — precisely the trap.
    if (url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'gemma:2b' }] }));
    res.statusCode = 404;
    res.end('{}');
  });

  const asVllm = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/v1/models') {
      return void res.end(JSON.stringify({ data: [{ id: 'google/gemma-4-27b-it' }] }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
  });

  // Port 0 and not fixed numbers: test files run in parallel.
  const ollamaUrl = `http://127.0.0.1:${await listen(asOllama)}`;
  const vllmUrl = `http://127.0.0.1:${await listen(asVllm)}`;
  try {
    const { detectProtocol } = await import('../src/provider.js');
    check(
      'a server with /api/version is Ollama, even though it serves /v1/models',
      (await detectProtocol(ollamaUrl)) === 'ollama',
    );
    check(
      'a server with only /v1/models is OpenAI-compatible',
      (await detectProtocol(vllmUrl)) === 'openai',
    );

    // Sending `think: false` blindly gives HTTP 400 on a model without that
    // capability; not sending it to a thinking model yields 2665 characters of
    // reasoning and zero characters of answer. Both measured, neither tested —
    // while the stub already offered the capabilities.
    const { chatStream } = await import('../src/provider.js');
    const talk = async (model: string) => {
      const cfg = await baseConfig();
      cfg.chat = { ...cfg.chat, host: ollamaUrl, protocol: 'ollama', model, warmup: false };
      cfg.embed = null;
      lastChat = '';
      for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
      return JSON.parse(lastChat) as { think?: boolean };
    };
    check('a thinking model gets think: false along', (await talk('thinker:8b')).think === false);
    check('a model without that capability does not', (await talk('gemma:2b')).think === undefined);

    let message = '';
    try {
      await detectProtocol(`http://127.0.0.1:${await closedPort()}`);
    } catch (err) {
      message = (err as Error).message;
    }
    // Without the attempted paths, "cannot connect" leaves you guessing whether
    // the address, the port or the protocol is wrong.
    check(
      'a dead host names both attempts',
      message.includes('/api/version') && message.includes('/v1/models'),
      message,
    );

    // A gateway that answers every path with 200 was recognized as Ollama,
    // after which the app sent keep_alive and num_ctx to a server that does
    // nothing with them. The `version` field really has to be in there.
    const asGateway = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if ((req.url ?? '') === '/v1/models') {
        return void res.end(JSON.stringify({ data: [{ id: 'something' }] }));
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const gatewayPort = await listen(asGateway);
    try {
      check(
        'a server that answers everything with 200 is not an Ollama',
        (await detectProtocol(`http://127.0.0.1:${gatewayPort}`)) === 'openai',
      );
    } finally {
      await close(asGateway);
    }

    // An empty model name: work it out yourself. With vLLM that is unambiguous.
    const cfgPath = join(tmpdir(), `sitemind-vllm-${process.pid}.json`);
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sources: [{ id: 'x', title: 'X' }],
        chat: { host: vllmUrl, model: '', warmup: false },
        embed: null,
      }),
    );
    const cfg = await loadConfig(cfgPath);
    const { connect } = await import('../src/provider.js');
    const status = await connect(cfg);
    check('an empty "model" is discovered', cfg.chat.model === 'google/gemma-4-27b-it', cfg.chat.model);
    check('the discovered protocol is in the status', status.chatProtocol === 'openai', status.chatProtocol);
    check('without an embed endpoint the app searches on keywords', status.searchMode === 'keyword', status.searchMode);
    rmSync(cfgPath, { force: true });
  } finally {
    await close(asOllama);
    await close(asVllm);
  }
});

/**
 * The OpenAI stream is SSE and not NDJSON: `data: {…}` per line, `[DONE]` as
 * the closer, and the token sits in `choices[0].delta.content`. If the parser
 * reads that wrong, the answer stays empty without a single error message.
 */
/**
 * The per-request deadline may not cut the answer in half.
 *
 * A fetch signal stays attached to the body stream after the headers. Measured:
 * a healthy stream that sends a line every 100 ms was truncated by a deadline
 * of 500 ms after 4 of the 20 pieces. On a chat answer that is fatal — 1500
 * tokens at ~8 tokens/s takes well over three minutes, so the deadline of 120 s
 * cuts the answer itself in half, and because that error carries no status the
 * app marks itself offline for everybody afterwards.
 */
checkedTest('Deadline does not cut the answer in half', async (check) => {
  // The server sends its headers and a first line at once, and the rest of
  // the body only when the test opens the gate — after the deadline has
  // fired. That makes the order fixed instead of a race between two real
  // clocks: this used to be a stream of a line every 40 ms against a 400 ms
  // deadline, which needed the machine to keep pace.
  const LINES = 5;
  let opened: Promise<void> = Promise.resolve();
  const server = http.createServer((_req, res) => {
    res.on('error', () => {});
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ n: 0 })}\n`);
    void opened.then(() => {
      if (res.destroyed) return;
      for (let n = 1; n < LINES; n++) res.write(`${JSON.stringify({ n })}\n`);
      res.end();
    });
  });
  const port = await listen(server);

  /**
   * One request under a deadline of `ms`. The headers have to beat that
   * deadline for the body to be what is tested; when they did not (a loaded
   * machine), the round says so and the caller tries a longer deadline —
   * that is a precondition, not the outcome.
   */
  const round = async (ms: number, detach: boolean) => {
    const deadline = withDeadline(undefined, ms);
    // Same length, created after it: Node fires equal timers in creation
    // order, so once this one fires the deadline's has fired too (or was
    // cleared by `detach`).
    const past = new Promise((resolve) => setTimeout(resolve, ms));
    let release!: () => void;
    opened = new Promise<void>((resolve) => { release = resolve; });
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${port}/`, { signal: deadline.signal });
    } catch {
      release();
      await past;
      return null;
    }
    if (detach) deadline.detach();
    await past;
    release();
    let text = '';
    let error: string | null = null;
    try {
      for await (const piece of res.body!) text += Buffer.from(piece).toString();
    } catch (err) { error = (err as Error).name; }
    return { lines: text.split('\n').filter(Boolean).length, error };
  };
  const firstThatGotHeaders = async (detach: boolean) => {
    for (const ms of [400, 1600, 6400, 25_600]) {
      const outcome = await round(ms, detach);
      if (outcome) return outcome;
    }
    return { lines: 0, error: 'the headers never arrived within the deadline' };
  };

  try {
    // Without detach: the deadline truncates a healthy stream.
    const tight = await firstThatGotHeaders(false);
    check('a coupled deadline does truncate the body', tight.error !== null && tight.lines < LINES, JSON.stringify(tight));

    // With detach after the headers: the answer comes in complete.
    const loose = await firstThatGotHeaders(true);
    check(
      'after detach the whole answer comes through, even past the deadline',
      loose.error === null && loose.lines === LINES,
      JSON.stringify(loose),
    );

    // The visitor signal keeps working; only the clock is detached.
    const visitor = new AbortController();
    const combined = withDeadline(visitor.signal, 60_000);
    combined.detach();
    visitor.abort();
    check('detach does not touch the visitor signal', combined.signal.aborted);
  } finally {
    await close(server);
  }
});

/**
 * A CPU Ollama embeds one request at a time. The second slot's request waited
 * inside the server, and that wait counted towards its deadline: measured with
 * bge-m3 on a Pi 5, it timed out without having started, was split, and every
 * half was computed again. With `HostLine` an answer to another request
 * restarts the clock. The second round runs on reused keep-alive sockets plus
 * new ones, so the requests reach the server out of send order — which is what
 * broke a first version that started the clock once the earlier-sent requests
 * were done.
 */
checkedTest('Embed deadline on a serial server', async (check) => {
  // Works one request at a time, like a CPU embedder. Four requests at once
  // queue up to 4 x WORK_MS inside it, so without the line the last one can
  // only miss DEADLINE_MS: no timer fires early, whatever the load. With the
  // line, each answer restarts the clock, so the margin that matters is
  // DEADLINE_MS - WORK_MS between two answers. That margin was 250 ms
  // (150 against 400) and a loaded Pi spent it before the first answer: all
  // four timed out. Same ratio of 2.5, now with 900 ms to spare.
  const WORK_MS = 600;
  const DEADLINE_MS = 1500;
  let busy = Promise.resolve();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      busy = busy.then(() => new Promise<void>((resolve) => setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
        resolve();
      }, WORK_MS)));
    });
  });
  const port = await listen(server);
  const host = `http://127.0.0.1:${port}`;
  const call = async (line: HostLine | null) => {
    const turn = line?.enter();
    try {
      await postJson(host, '/api/embed', {}, 'ollama', { timeoutMs: DEADLINE_MS, turn });
      turn?.leave(true);
      return 'ok';
    } catch (err) {
      turn?.leave(false);
      return err instanceof ModelError && err.timedOut ? 'timeout' : String(err);
    }
  };
  try {
    const without = await Promise.all([call(null), call(null), call(null), call(null)]);
    check('without the line, a request queued in the server runs into its deadline', without.includes('timeout'),
      without.join(', '));
    await busy;
    const line = new HostLine();
    const withLine = await Promise.all([call(line), call(line), call(line), call(line)]);
    check('with the line, four queued requests all finish', withLine.every((r) => r === 'ok'), withLine.join(', '));
  } finally {
    await busy;
    await close(server);
  }
});

checkedTest('OpenAI stream (vLLM)', async (check) => {
  let lastBody: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ data: [{ id: 'gemma' }] }));
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      lastBody = JSON.parse(body || '{}');
      const hasSystem = (lastBody.messages as { role: string }[]).some((m) => m.role === 'system');
      // Pretends to be a Gemma template: a separate system role is refused with
      // a 400 that names the word "system".
      if (hasSystem) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        return void res.end(
          JSON.stringify({ error: { message: 'System role not supported by this template' } }),
        );
      }
      res.setHeader('content-type', 'text/event-stream');
      res.write(': keepalive\n\n');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' world' } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 42 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  const port = await listen(server);
  const cfgPath = join(tmpdir(), `sitemind-sse-${process.pid}.json`);
  try {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sources: [{ id: 'x', title: 'X' }],
        chat: { host: `http://127.0.0.1:${port}`, model: 'gemma', protocol: 'openai' },
        embed: null,
      }),
    );
    const cfg = await loadConfig(cfgPath);
    const { chatStream } = await import('../src/provider.js');

    let answer = '';
    for await (const token of chatStream(cfg, [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Say something.' },
    ])) {
      answer += token;
    }
    check('the SSE tokens come out in order', answer === 'Hello world', JSON.stringify(answer));
    // The 400 comes before the first token, so retrying with the system text
    // folded in is safe — and it is the only way to find out.
    check(
      'a template without a system role is served after one 400 after all',
      !(lastBody.messages as { role: string }[]).some((m) => m.role === 'system'),
      JSON.stringify(lastBody.messages),
    );
    check(
      'the system text goes along in the first user turn',
      String((lastBody.messages as { content: string }[])[0]?.content).includes('Be brief.'),
      JSON.stringify(lastBody.messages),
    );
    // Without this flag no usage comes along in a stream, and then the
    // truncation warning that exists with Ollama is silently gone here.
    check(
      'stream_options asks for usage, otherwise the truncation warning disappears',
      (lastBody.stream_options as { include_usage?: boolean })?.include_usage === true,
      JSON.stringify(lastBody.stream_options),
    );
    check(
      'num_ctx and keep_alive do not go along to an OpenAI server',
      !('options' in lastBody) && !('keep_alive' in lastBody),
      Object.keys(lastBody).join(', '),
    );
  } finally {
    await close(server);
    rmSync(cfgPath, { force: true });
  }
});

/**
 * A reasoning model behind an OpenAI-compatible server. Measured on llama.cpp
 * with Qwen3.6 and thinking on: page mode spent all 1500 tokens on
 * `reasoning_content`, the page stayed empty for 57 s and then said "ask a
 * shorter question"; with `reasoning_format: none` the reasoning itself went
 * onto the page. The stub plays four servers on one port, chosen by model name.
 */
checkedTest('OpenAI stream with reasoning', async (check) => {
  const bodies: Record<string, unknown>[] = [];
  const sse = (res: http.ServerResponse, pieces: object[]) => {
    res.setHeader('content-type', 'text/event-stream');
    for (const piece of pieces) res.write(`data: ${JSON.stringify(piece)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  };
  const reasoning = (text: string) => ({ choices: [{ delta: { reasoning_content: text } }] });
  const content = (text: string) => ({ choices: [{ delta: { content: text } }] });
  const finish = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }] });
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ data: ['qwen', 'strict', 'budget', 'inline', 'inline-budget', 'thought-only',
        'nomodel', 'vllm-strict'].map((id) => ({ id })) }));
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { model: string; chat_template_kwargs?: { enable_thinking?: boolean } };
      bodies.push(body);
      const thinkingOff = body.chat_template_kwargs?.enable_thinking === false;
      if (body.model === 'strict' && body.chat_template_kwargs) {
        // OpenAI itself: an unknown field is a 400 before the first token.
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: chat_template_kwargs' } }));
      }
      if (body.model === 'nomodel') {
        // A 400 that has nothing to do with the kwarg, with or without it.
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: 'unrecognized model: nomodel' } }));
      }
      if (body.model === 'vllm-strict' && body.chat_template_kwargs) {
        // vLLM with `extra="forbid"`: pydantic's 422 names the field in `loc`.
        res.statusCode = 422;
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: "[{'type': 'extra_forbidden', 'loc': ('body', " +
          "'chat_template_kwargs'), 'msg': 'Extra inputs are not permitted'}]" } }));
      }
      if (body.model === 'inline-budget') {
        // No reasoning parser, and the budget ran out inside the think block.
        return sse(res, [content('<think>abc'), content('def'), finish('length')]);
      }
      if (body.model === 'thought-only') {
        // Reasoning, then a normal stop without a word of answer.
        return sse(res, [reasoning('Let me think'), reasoning(' about this…'), finish('stop')]);
      }
      if (body.model === 'budget') {
        // A model that ignores the kwarg and thinks until max_tokens.
        return sse(res, [reasoning('Let me think'), reasoning(' about this…'), finish('length')]);
      }
      if (body.model === 'inline') {
        // No reasoning parser on the server: the reasoning arrives in `content`.
        return sse(res, [content('<thi'), content('nk>weighing the'), content(' excerpts</thi'), content('nk>\n\nThe answer.'), finish('stop')]);
      }
      // `qwen` and `strict`: reasoning unless it was switched off.
      return sse(res, [
        ...(thinkingOff ? [] : [reasoning('pondering')]),
        content('Hello'), content(' world'), finish('stop'),
      ]);
    });
  });
  const port = await listen(server);
  try {
    const { chatStream } = await import('../src/provider.js');
    const { describeError } = await import('../src/request.js');
    const cfg = await baseConfig();
    // One config per model and kept: what is learned is remembered per
    // endpoint object, the way a running app holds on to its `cfg.chat`.
    const configs = new Map<string, typeof cfg>();
    const talk = async (model: string) => {
      if (!configs.has(model)) {
        configs.set(model, { ...cfg, chat: { ...cfg.chat, host: `http://127.0.0.1:${port}`, protocol: 'openai' as const, model, warmup: false, maxTokens: 1500 } });
      }
      const c = configs.get(model)!;
      let text = '';
      let error: unknown = null;
      try {
        for await (const token of chatStream(c, [{ role: 'user', content: 'hi' }])) text += token;
      } catch (err) {
        error = err;
      }
      return { text, error };
    };

    bodies.length = 0;
    const qwen = await talk('qwen');
    check('reasoning is switched off per request by default',
      (bodies[0]?.chat_template_kwargs as { enable_thinking?: boolean })?.enable_thinking === false, JSON.stringify(bodies[0]));
    check('the answer comes through', qwen.text === 'Hello world' && qwen.error === null, JSON.stringify(qwen));

    bodies.length = 0;
    const strict = await talk('strict');
    check('a server that refuses the kwarg is asked again without it', strict.text === 'Hello world', JSON.stringify(strict));
    check('…and exactly once', bodies.length === 2 && !('chat_template_kwargs' in bodies[1]!), JSON.stringify(bodies));
    check('reasoning_content deltas never reach the answer', !strict.text.includes('pondering'), strict.text);
    bodies.length = 0;
    await talk('strict');
    check('the refusal is remembered for that endpoint', bodies.length === 1 && !('chat_template_kwargs' in bodies[0]!), JSON.stringify(bodies));

    const budget = await talk('budget');
    const described = describeError(budget.error);
    check('a budget spent on reasoning is named as such, not as "ask a shorter question"',
      /reasoning/.test(described.message) && /chat\.maxTokens/.test(described.message) && !/shorter/.test(described.message),
      described.message);
    check('that message carries no code, so it is not replaced by the generic translation', described.code === undefined, String(described.code));

    const inlineBudget = await talk('inline-budget');
    check('a budget spent inside an unclosed inline <think> is a reasoning-budget error too',
      /on reasoning/.test(describeError(inlineBudget.error).message) && inlineBudget.text === '',
      describeError(inlineBudget.error).message);

    const thoughtOnly = await talk('thought-only');
    const thoughtMessage = describeError(thoughtOnly.error);
    check('reasoning and then a normal stop is explained, not left as "No answer received."',
      /characters of reasoning and then stopped without an answer/.test(thoughtMessage.message) &&
        thoughtMessage.code === undefined && thoughtOnly.text === '', JSON.stringify(thoughtMessage));

    bodies.length = 0;
    const nomodel = await talk('nomodel');
    check('a 400 that does not name the kwarg is not retried without it',
      bodies.length === 1 && nomodel.error !== null, JSON.stringify(bodies));
    bodies.length = 0;
    await talk('nomodel');
    check('…and the endpoint keeps switching reasoning off',
      (bodies[0]?.chat_template_kwargs as { enable_thinking?: boolean })?.enable_thinking === false, JSON.stringify(bodies));

    bodies.length = 0;
    const vllm = await talk('vllm-strict');
    check("vLLM's extra_forbidden on the kwarg is recognized and asked again without it",
      vllm.text === 'Hello world' && bodies.length === 2 && !('chat_template_kwargs' in bodies[1]!), JSON.stringify(bodies));

    const inline = await talk('inline');
    check('an inline <think> block is held back, the answer after it comes through',
      inline.text === 'The answer.' && inline.error === null, JSON.stringify(inline));
  } finally {
    await close(server);
  }
});

checkedTest('Network errors', async (check) => {
  // Node reports DNS, TLS and connection errors all as "fetch failed" and hides
  // the cause in `cause`. Bare, that message is unusable: it does not say
  // whether you should check the URL, your VPN or a certificate.
  const dnsError = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND intern.example'), { code: 'ENOTFOUND' }),
  });
  const described = describeFetchError(dnsError);
  check(
    'fetch failed gives up the underlying cause',
    described.includes('ENOTFOUND') && described.includes('intern.example'),
    described,
  );
  check(
    'an aborted request stays plain "timeout"',
    describeFetchError(Object.assign(new Error('aborted'), { name: 'AbortError' })) === 'timeout',
  );
});
