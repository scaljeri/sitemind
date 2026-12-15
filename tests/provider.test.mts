/**
 * `src/provider.ts`, `src/model.ts` and `src/openai.ts` against stub model servers,
 * and `src/neterror.ts`.
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { HostLine, ModelError, postBytes, postDiscard, postJson, postStream, readLines, withDeadline } from '../src/model.js';
import { describeFetchError } from '../src/neterror.js';
import { checkedTest, baseConfig, close, closedPort, listen } from './helpers.mjs';

test('Chat budgets outlast the transport defaults; transport timeouts remain recoverable', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/body')) res.flushHeaders();
    if (req.url?.endsWith('/stall')) return;
    // Thirty times Undici's compressed 10 ms timeouts below: they fire first
    // unless SiteMind's own budget replaces them.
    const timer = setTimeout(() => res.end('ok\n'), 300);
    res.on('close', () => clearTimeout(timer));
  });
  const host = `http://127.0.0.1:${await listen(server)}`;
  const original = getGlobalDispatcher();
  // Compress Undici's five-minute defaults without shortening SiteMind's budget.
  const transport = new Agent({ headersTimeout: 10, bodyTimeout: 10 });
  setGlobalDispatcher(transport);
  try {
    await t.test('chat can wait for headers, including during warmup', async () => {
      const [res] = await Promise.all([
        postStream(host, '/headers', {}, 'ollama', undefined, 10_000),
        postDiscard(host, '/headers', {}, 'ollama', undefined, 10_000),
      ]);
      assert.equal(await res.text(), 'ok\n');
    });
    await t.test('early headers do not shorten the first-token wait', async () => {
      const res = await postStream(host, '/body', {}, 'openai', undefined, 10_000);
      assert.equal(await res.text(), 'ok\n');
    });
    await t.test('a visitor can still cancel a stream after headers', async () => {
      const visitor = new AbortController();
      const res = await postStream(host, '/body/stall', {}, 'openai', visitor.signal, 10_000);
      visitor.abort();
      await assert.rejects(readLines(res.body!, visitor.signal).next(), { name: 'AbortError' });
    });
    await t.test('transport header and body timeouts take the timeout recovery path', async () => {
      const timeout = (err: unknown) => err instanceof ModelError && err.timedOut && /UND_ERR_/.test(err.message);
      const res = await fetch(`${host}/body/stall`);
      await Promise.all([
        assert.rejects(postBytes(host, '/headers/stall', {}, 'ollama', { timeoutMs: 5_000 }), timeout),
        assert.rejects(postBytes(host, '/body/stall', {}, 'ollama', { timeoutMs: 5_000 }), timeout),
        assert.rejects(readLines(res.body!, undefined, { firstTokenBy: Date.now() + 5_000 }).next(), timeout),
      ]);
    });
  } finally {
    setGlobalDispatcher(original);
    await transport.destroy();
    await close(server);
  }
});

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
    // That a server with /api/version is Ollama, and that it is asked first,
    // is in ollama.test.mts.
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
    const vllmDir = mkdtempSync(join(tmpdir(), 'sitemind-vllm-'));
    const cfgPath = join(vllmDir, 'config.json');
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
    rmSync(vllmDir, { recursive: true, force: true });
  } finally {
    await close(asOllama);
    await close(asVllm);
  }
});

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
  // Works one request at a time, like a CPU embedder. Three requests at once
  // queue up to 3 x WORK_MS inside it, so without the line the last one can
  // only miss DEADLINE_MS: no timer fires early, whatever the load. With the
  // line, each answer restarts the clock, so the margin that matters is
  // DEADLINE_MS - WORK_MS between two answers. That margin was 250 ms
  // (150 against 400) and a loaded Raspberry Pi 5 spent it before the first answer: all
  // four timed out. Same ratio of 2.5, now with 900 ms to spare. The two cases
  // run side by side, each against a server of its own, so the file waits once.
  const WORK_MS = 600;
  const DEADLINE_MS = 1500;
  const serialServer = () => {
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
    return { server, idle: () => busy };
  };
  const call = async (host: string, line: HostLine | null) => {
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
  const plain = serialServer();
  const lined = serialServer();
  const plainHost = `http://127.0.0.1:${await listen(plain.server)}`;
  const linedHost = `http://127.0.0.1:${await listen(lined.server)}`;
  try {
    const line = new HostLine();
    const [without, withLine] = await Promise.all([
      Promise.all([call(plainHost, null), call(plainHost, null), call(plainHost, null)]),
      Promise.all([call(linedHost, line), call(linedHost, line), call(linedHost, line)]),
    ]);
    check('without the line, a request queued in the server runs into its deadline', without.includes('timeout'),
      without.join(', '));
    check('with the line, three queued requests all finish', withLine.every((r) => r === 'ok'), withLine.join(', '));
  } finally {
    await Promise.all([plain.idle(), lined.idle()]);
    await Promise.all([close(plain.server), close(lined.server)]);
  }
});

/**
 * The OpenAI stream is SSE and not NDJSON: `data: {…}` per line, `[DONE]` as
 * the closer, and the token sits in `choices[0].delta.content`. If the parser
 * reads that wrong, the answer stays empty without a single error message.
 */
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
  const sseDir = mkdtempSync(join(tmpdir(), 'sitemind-sse-'));
  const cfgPath = join(sseDir, 'config.json');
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
    rmSync(sseDir, { recursive: true, force: true });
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

/**
 * The seam's error classification and detection.
 */
checkedTest('Model errors are classified on what the server said', async (check) => {
  const { looksLikeSystemRoleError, looksLikeKwargsError } = await import('../src/provider.js');
  const { readTimeout, IDLE_TIMEOUT_MS, get } = await import('../src/model.js');
  // The message carries the host; a host named "system-model.example" made every 400 a
  // system-role refusal, folded the prompt for good and asked again.
  const http400 = (detail: string, host = 'http://system-model.example:8000') =>
    new ModelError(`${host}/v1/chat/completions gave HTTP 400: ${detail}`, undefined, 400, false, { detail });
  check('a host with "system" in it is not a system-role refusal',
    !looksLikeSystemRoleError(http400('max_tokens is too large')));
  check('nor is a host whose name reads like role wording',
    !looksLikeSystemRoleError(http400('max_tokens is too large', 'http://system-prompt-gw:8000')));
  check('"system" without role wording is not either', !looksLikeSystemRoleError(http400('the system is overloaded')));
  check('Gemma\'s refusal still is', looksLikeSystemRoleError(http400('System role not supported', 'http://h')));
  check('…and so is a role list that names system', looksLikeSystemRoleError(http400("Unexpected role 'system'", 'http://h')));
  check('the kwarg check reads the detail too',
    !looksLikeKwargsError(new ModelError('http://chat_template_kwargs.invalid/v1 gave HTTP 400: unknown model', undefined, 400, false,
      { detail: 'unknown model' })));

  // After the first token only data lines restart the idle clock: a server
  // sending nothing but `: keepalive` comments never timed out.
  const now = 1_000_000;
  check('the idle limit runs from the last data line, not the last read',
    readTimeout({ firstTokenBy: 0, lastDataAt: now - 50_000 }, now).ms === IDLE_TIMEOUT_MS - 50_000);

  // get(): a non-OK body is released, and a timeout says so.
  let abandoned = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/hang') return; // never answers
    res.writeHead(404, { 'content-type': 'application/json' });
    res.write('{"partial":');
    res.on('close', () => { if (!res.writableFinished) abandoned++; });
  });
  const host = `http://127.0.0.1:${await listen(server)}`;
  try {
    const timeout = await get(host, '/hang', null, 100).then(() => null, (e: unknown) => e);
    check('a get() that runs out of time is marked timedOut', timeout instanceof ModelError && timeout.timedOut,
      String(timeout));
    const notFound = await get(host, '/x', null, 5_000).then(() => null, (e: unknown) => e);
    for (let i = 0; i < 50 && abandoned === 0; i++) await new Promise((r) => setTimeout(r, 20));
    check('a get() with an error status releases the body', notFound instanceof ModelError && abandoned === 1,
      `abandoned=${abandoned}`);
  } finally {
    server.closeAllConnections();
    await close(server);
  }
});

checkedTest('Detection does not guess openai when /api/version did not answer', async (check) => {
  const { detectProtocol } = await import('../src/provider.js');
  // Ollama serves /v1/models too. When /api/version timed out or dropped the
  // connection (a busy Ollama), detection fell through to /v1/models, said
  // "openai", and cached it for the life of the process.
  let mode: 'drop' | '503' | 'ok' = 'drop';
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/version') {
      if (mode === 'drop') return void req.socket.destroy();
      if (mode === '503') { res.statusCode = 503; return void res.end('{}'); }
      return void res.end(JSON.stringify({ version: '0.9.0' }));
    }
    if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'm' }] }));
    res.statusCode = 404;
    res.end('{}');
  });
  const host = `http://127.0.0.1:${await listen(server)}`;
  try {
    const dropped = await detectProtocol(host).then((p) => p, (e: unknown) => e);
    check('a dropped /api/version is an error to retry, not "openai"', dropped instanceof ModelError, String(dropped));
    mode = '503';
    const busy = await detectProtocol(host).then((p) => p, (e: unknown) => e);
    check('a 5xx on /api/version is too', busy instanceof ModelError, String(busy));
    mode = 'ok';
    check('…and nothing was cached: the next attempt finds Ollama', (await detectProtocol(host)) === 'ollama');
  } finally {
    await close(server);
  }
});

checkedTest('OpenAI stream: in-band errors and a server that ignores stream', async (check) => {
  const { chatStream, connect } = await import('../src/provider.js');
  const { ModelOutputError } = await import('../src/model.js');
  const { outageVerdict } = await import('../src/request.js');
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    if (req.url === '/api/version') {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ version: '0.9.0' }));
    }
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ data: ['busy', 'garbage', 'plain', 'plain-error'].map((id) => ({ id })) }));
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { model: string; stream?: boolean };
      if (!body.stream) {
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ choices: [{ message: { content: 'o' } }] }));
      }
      if (body.model === 'plain') {
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ choices: [{ message: { content: 'Whole answer' }, finish_reason: 'stop' }] }));
      }
      if (body.model === 'plain-error') {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        return void res.end(JSON.stringify({ error: { message: 'context length exceeded', code: 400 } }));
      }
      res.setHeader('content-type', 'text/event-stream');
      if (body.model === 'busy') {
        res.write(`data: ${JSON.stringify({ error: { code: 429, message: 'too many requests' } })}\n\n`);
      } else {
        res.write('data: {not json\n\n');
      }
      res.end();
    });
  });
  const host = `http://127.0.0.1:${await listen(server)}`;
  try {
    const cfg = await baseConfig();
    const talk = async (model: string) => {
      const c = { ...cfg, chat: { ...cfg.chat, host, protocol: 'openai' as const, model, warmup: false } };
      try {
        for await (const _ of chatStream(c, [{ role: 'user', content: 'hi' }])) { /* drain */ }
        return null;
      } catch (err) { return err; }
    };
    const busy = await talk('busy');
    check('a mid-stream 429 keeps its status', busy instanceof ModelError && busy.status === 429, String(busy));
    check('…so it does not put the app offline', outageVerdict(busy, 1, 1, true, null) === 'none');
    const garbage = await talk('garbage');
    check('an unparseable stream line is unusable output, not an outage', garbage instanceof ModelOutputError,
      String(garbage));
    const plain = await talk('plain');
    check('a plain JSON answer to a streaming request is named, not "incomplete"',
      plain instanceof ModelOutputError && /plain JSON/.test(plain.message) && plain.message.includes('Whole answer'),
      String(plain));
    const plainError = await talk('plain-error');
    check('a 200 JSON error body gives its own message and code',
      plainError instanceof ModelError && plainError.status === 400 && /context length/.test(plainError.message),
      String(plainError));

    // An explicitly configured protocol is used, not detected: this server
    // also has /api/version, and the log said "Connected to Ollama".
    seen.length = 0;
    const lines: string[] = [];
    const c = { ...cfg, chat: { ...cfg.chat, host, protocol: 'openai' as const, model: 'busy', warmup: false }, embed: null };
    const status = await connect(c, (line) => lines.push(line));
    check('a configured openai protocol is not overridden by detection',
      status.ok && lines.some((l) => /OpenAI-compatible/.test(l)) && !lines.some((l) => /Ollama/.test(l)), lines.join(' | '));
    check('…and /api/version is not asked', !seen.includes('/api/version'), seen.join(', '));
  } finally {
    await close(server);
  }
});

test('postBytes and readLines bound response/line sizes and cancel reader on timeout', async (t) => {
  const { ModelOutputError } = await import('../src/model.js');
  const { EmbedBatcher } = await import('../src/embed-batcher.js');

  await t.test('postBytes refuses a response larger than maxBytes with ModelOutputError', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(2048));
    });
    const host = `http://127.0.0.1:${await listen(server)}`;
    try {
      const err = await postBytes(host, '/big', {}, 'ollama', { maxBytes: 512 } as never).then(() => null, (e: unknown) => e);
      assert(err instanceof ModelOutputError, `expected ModelOutputError, got ${String(err)}`);
    } finally {
      await close(server);
    }
  });

  await t.test('readLines refuses an unterminated line larger than maxLineChars with ModelOutputError', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'.repeat(1024)));
        controller.close();
      },
    });
    const err = await (async () => {
      for await (const _ of (readLines as (...a: unknown[]) => AsyncGenerator<string>)(stream, undefined, undefined, 256)) {
        /* drain */
      }
      return null;
    })().catch((e: unknown) => e);
    assert(err instanceof ModelOutputError, `expected ModelOutputError, got ${String(err)}`);
  });

  await t.test('readLines decodes a multibyte character split across network pieces', async () => {
    const bytes = new TextEncoder().encode('café ☕\nnaïve 🚀');
    // Cut inside "é" (2 bytes), inside "☕" (3 bytes) and inside the unterminated tail's "🚀" (4 bytes).
    const cuts = [4, 8, 19, bytes.length];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let from = 0;
        for (const to of cuts) {
          controller.enqueue(bytes.slice(from, to));
          from = to;
        }
        controller.close();
      },
    });
    const lines: string[] = [];
    for await (const line of readLines(stream, undefined)) lines.push(line);
    assert.deepEqual(lines, ['café ☕', 'naïve 🚀']);
  });

  await t.test('an OpenAI stream with CRLF line endings and split characters answers in full', async () => {
    const { chatStream } = await import('../src/provider.js');
    const event = (o: unknown) => `data: ${JSON.stringify(o)}\r\n\r\n`;
    const wire = Buffer.from(
      event({ choices: [{ delta: { content: 'Ünïcödé ' } }] })
      + event({ choices: [{ delta: { content: '答え' }, finish_reason: 'stop' }] })
      + 'data: [DONE]\r\n\r\n',
    );
    const server = http.createServer((req, res) => {
      if (req.url !== '/v1/chat/completions') {
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ data: [{ id: 'm' }] }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // One byte per write so every multibyte character and every \r\n is split.
      let i = 0;
      const next = () => {
        if (i >= wire.length) return void res.end();
        res.write(wire.subarray(i, ++i), next);
      };
      next();
    });
    const host = `http://127.0.0.1:${await listen(server)}`;
    try {
      const cfg = await baseConfig();
      const c = { ...cfg, chat: { ...cfg.chat, host, protocol: 'openai' as const, model: 'm', warmup: false } };
      let text = '';
      for await (const token of chatStream(c, [{ role: 'user', content: 'hi' }])) text += token;
      assert.equal(text, 'Ünïcödé 答え');
    } finally {
      await close(server);
    }
  });

  await t.test('readLines cancels the underlying reader when a read times out', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; },
    });
    const gen = readLines(stream, undefined, { firstTokenBy: Date.now() + 20 });
    await assert.rejects(gen.next(), ModelError);
    // Notice we did NOT call gen.return() yet: timeout itself must cancel the reader.
    assert.equal(cancelled, true, 'reader was not cancelled on timeout');
  });

  await t.test('EmbedBatcher cancels an entry if signal aborts during registration', async () => {
    const cfg = await baseConfig();
    const batcher = new EmbedBatcher(cfg);
    const controller = new AbortController();
    const origSchedule = batcher['schedule'].bind(batcher);
    let calls = 0;
    batcher['schedule'] = () => {
      if (++calls === 1) controller.abort(new Error('aborted mid-register'));
      origSchedule();
    };
    await assert.rejects(batcher.run(['first', 'second'], controller.signal), /aborted mid-register/);
    assert.equal(batcher['pending'].length, 0, 'aborted entry stayed in pending queue');
  });
});

