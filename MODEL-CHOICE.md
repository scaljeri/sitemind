# Model choice

Which Ollama models are candidates for this app, and how to pick one for *your*
site. This document is derived from the code (`src/answer.ts`, `src/ollama.ts`,
`src/search.ts`, `src/store.ts`, `src/indexer.ts`) and from the Ollama library;
where a number could not be established firmly, that is noted. Numbers about
memory are on-disk sizes of the default quantization (usually Q4_K_M) — resident
memory sits a little above that. Always check with `ollama show <model>` and
`ollama list` on your own machine; the library changes faster than this file.

See `OLLAMA.md` for installing and connecting; this document is only about the
choice.

## 1. What the app asks of a model

There are two roles, each with its own requirements. Both are kept warm at the
same time, so the memory of both adds up.

### `embedModel` — indexing and searching

- Gets the text of each chunk including its heading path (`embeddableText`),
  ~1400 characters. That is roughly 350–500 tokens; Dutch tokenizes slightly less
  favorably than English. The model has to handle that without truncating —
  Ollama quietly truncates at the model's maximum input length, and then you only
  embed the start of every chunk.
- Has to put the question and the chunks in the same space, regardless of
  language. A Dutch question about an English documentation site (or the other
  way around) only works with a multilingual model.
- Is called hundreds of times while indexing and once per question. So speed
  matters mainly while indexing; while searching you do not notice it.

### `chatModel` — answering

- Gets an **English** system prompt and a user message with numbered chunks and
  the question. Has to answer in the language of the question (`Write in the same
  language as the question.` — deliberately without an example language, see
  `CLAUDE.md`). Small models slide off here into English, or into the English of
  the chunks.
- Has to stay strictly with the chunks and **cite every claim** with `[n]`
  (reference mode) or `<a class="ref" href="#source-N">N</a>` (page mode). Leaving
  out citations is the most common failure of small models (see the table in
  `OLLAMA.md`).
- In **page mode** (the default) it also has to use a fixed vocabulary of ~20 tags
  and ~25 CSS classes from `skills/page-render.md` correctly, produce no markdown
  and no code fences, and start with `<article class="doc">`. Everything outside
  that vocabulary is filtered away by `sanitize.js`, so it never goes wrong — but
  a model that does not pick up the classes produces a flat page with only
  headings and paragraphs. This is the mode that makes the difference between an
  8B and a 24B model.
- Runs with `temperature: 0.2` and without `num_predict`: the model decides for
  itself when it is done.

### The context window: `numCtx` = 8192

`selectContext()` in `src/answer.ts` reckons with ~4 characters per token and
first reserves system prompt + question + 2500 characters for the answer; the rest
is for chunks. With the current files:

| | Page mode | Reference mode |
| --- | --- | --- |
| Budget in characters (8192 × 4) | 32,768 | 32,768 |
| System prompt (measured) | 4,403 | 962 |
| Reserved (prompt + question + 2500) | ≈ 7,000 | ≈ 3,500 |
| Left for chunks | ≈ 25,800 | ≈ 29,200 |
| Cost per chunk (1400 + ~150 metadata) | ≈ 1,550 | ≈ 1,550 |
| Chunks that fit | ≈ 16 | ≈ 18 |

With `topK: 8` you therefore use about half the budget: the prompt is then ~17,000
characters in page mode, roughly 4,300 tokens by the 4-character rule. Two
caveats:

- **The 4-character rule is for English.** Dutch sits closer to 3–3.5 characters
  per token, and HTML chunks (tables, code) lower still. For a Dutch site, count
  on 5,000–6,000 tokens for the same prompt, plus 1,000–1,500 for a 450-word page
  in HTML. That still fits in 8192, but not comfortably. If you raise `topK` to 12
  or more, raise `numCtx` to 16384 as well — otherwise `selectContext` drops
  chunks without saying so, or worse, Ollama truncates at the start of the prompt
  itself, which is where the instructions are.
- **A reasoning model writes its thoughts into this window too.** See §2 on
  thinking mode; this is the main reason to turn it off.

Every model in the table below has a window of at least 16K, so `numCtx` is never
the model's limit — it is the knob you turn yourself. A larger window costs memory
(the KV cache grows linearly with it); at 8192 that is a few hundred MB up to
~1 GB, depending on the model.

## 2. Chat models

### Reasoning models: read this first

`chatStream` in `src/ollama.ts` and `src/openai.ts` reads only `message.content`
from every streaming chunk. Since Ollama 0.9, models with the capability
`thinking` put their reasoning in a separate field `message.thinking`, and that is
**on by default**, through the API as well. For this app that means:

1. **The page stays empty while the model thinks.** The reasoning does not arrive
   in `content`, so the browser sees nothing for seconds to minutes. For the
   visitor that is indistinguishable from a hang.
2. **The reasoning counts toward `numCtx`.** There is no `num_predict` on the
   request. A model that thinks for 3,000 tokens about eight Dutch chunks can push
   the answer out of the window — and then you lose exactly the chunks or the
   instructions at the start.
3. **With a model *without* the capability the reasoning does leak.** A
   home-built GGUF or an older Modelfile without a thinking template simply sends
   `<think>…` in `content`. `sanitize.js` strips the unknown tag, but the text
   inside stays, at the top of the page.

To check: `ollama show <model>` shows under *Capabilities* whether `thinking` is
listed. On this machine `gemma4:26b-mlx` has that capability;
`mistral-small:24b` and `qwen2.5:32b` do not.

What you can do, in order of tidiness:

- **Pick a variant without thinking mode.** Qwen offers those explicitly:
  `qwen3:4b-instruct-2507-*` and `qwen3:30b-a3b-instruct-2507-*` are pure
  instruction models. That is the cleanest solution and requires no code change.
- **Put `think: false` in the request.** Ollama's `/api/chat` accepts a top-level
  field `think` (boolean, or `low`/`medium`/`high` for some models). This is
  currently *not* in `chatStream`; it is one line in the body next to
  `stream: true`. There is no Modelfile parameter for it (`PARAMETER think false`
  errors out, GitHub issue #14809), and no env var either — it has to be per
  request.
- **Qwen3's soft switch `/no_think`.** Qwen3 hybrid models switch over when
  `/no_think` appears in the system prompt or the user message. Works without an
  API field, but is model-specific and sensitive to the model version; Qwen3.5 has
  a different template. Only as a last resort.

If you do want to run a reasoning model with thinking mode on, then `chatStream`
also has to start reading `message.thinking` and the server has to send a
"thinking…" status to the UI — that is work, and it is listed in `CLAUDE.md` as
unverified.

### Candidates

Memory = on-disk size of the default tag in the Ollama library (September 2026);
resident adds ~10–20% on top, plus the KV cache. "Dutch" is a judgment based on
the officially supported languages and the experience in `OLLAMA.md`, not on a
benchmark — reliable ones do not exist for Dutch. Measure for yourself, see §5.

| Model (tag) | Memory | Context (model) | Thinking mode | Instruction following | Dutch | Page mode |
| --- | --- | --- | --- | --- | --- | --- |
| `qwen3:4b-instruct-2507-q4_K_M` | ~2.5 GB | 256K | No | Reasonable for 4B | Yes (119 languages, Dutch listed explicitly) | Flat; headings and paragraphs only |
| `qwen3:8b` | ~5.2 GB | 40K | **Yes, on by default** | Good | Yes | Mediocre; citations sometimes drop out |
| `qwen3:14b` | ~9.3 GB | 40K | **Yes, on by default** | Good | Yes | Usable |
| `qwen3:30b-a3b-instruct-2507-q4_K_M` | ~19 GB | 256K | No | Good | Yes | Good; fast because only 3B is active |
| `qwen3:32b` | ~20 GB | 40K | **Yes, on by default** | Very good | Yes | Good, but slow on 32 GB |
| `qwen3.5:9b` / `:27b` | ~6.6 / ~17 GB | 256K | **Yes, on by default** (hybrid) | Good | Yes (201 languages claimed) | Unknown — not measured yet |
| `qwen3.6:27b` | ~18 GB | 256K | Probably; check with `ollama show` | Unknown | Unknown | Unknown |
| `qwen2.5:7b` / `:14b` | ~4.7 / ~9 GB | 32K | No | Good | Reasonable; Dutch not in the official list of 29 | 7b flat, 14b usable |
| `qwen2.5:32b` | ~19 GB | 32K | No | Very good | Good | Tidiest citations, but swapped on 32 GB (`OLLAMA.md`) |
| `mistral-small:24b` | ~14 GB | 32K | No | Very good | Good (Dutch officially supported) | Good — the current default |
| `llama3.1:8b` | ~4.9 GB | 128K | No | Reasonable | Weak; Dutch not official, switches to English | Flat; drops citations |
| `llama3.2:3b` | ~2.0 GB | 128K | No | Weak for this prompt | Weak | Not suitable |
| `gemma3:4b` / `:12b` / `:27b` | ~3.3 / ~8 / ~17 GB | 128K | No | 4b mediocre, 12b+ good | Good (140+ languages claimed) | 4b flat; 12b usable; 27b good |
| `gemma4:12b` / `:26b` / `:31b` | ~7.6 / ~19 / ~20 GB | 256K | **Yes** (capability `thinking`) | Unknown for this prompt | Unknown | Unknown — not measured yet |
| `phi4:14b` | ~9.1 GB | 16K | No | Good | Weak; trained on English | English sites only |

Notes on the qwen3 series, because that is where the question was:

- **`qwen3` (April 2025)** is one hybrid model per size: thinking mode on unless
  you turn it off. The `-2507` tags (July 2025) split that into separate
  `instruct` and `thinking` models, but only for 4B and 30B-A3B — for 8B, 14B and
  32B there is no instruct-only variant. If you want `qwen3:8b`, then
  `think: false` has to go in the code or `/no_think` in the prompt.
- **`qwen3:30b-a3b`** is a mixture of experts: 30B parameters on disk and in
  memory, but 3B active per token. So it generates as fast as a 3–4B model while
  its quality sits closer to 14B–32B. That is exactly the ratio this app needs:
  19 GB of memory is a lot, but on a 32 GB machine with `bge-m3` alongside it just
  fits — measure it, because `qwen2.5:32b` at 19 GB started swapping here. The
  instruct-2507 variant has no thinking mode and a 256K window.
- **`qwen3.5` and `qwen3.6`** (2026) are newer and claim more languages, but have
  not been tested in this app. Thinking mode is on by default for 3.5; for 3.6
  that is not confirmed. Treat them as candidates for the measurement in §5, not
  as a recommendation.
- **Tags with `-q8_0` or `-fp16`** are two to four times the size for a small gain
  in quality. For this task (short, grounded, structured) Q4_K_M is more than
  enough; prefer a larger Q4 over a smaller Q8.

## 3. Embedding models

| Model | Memory | Dimensions | Max. input | Multilingual | Note |
| --- | --- | --- | --- | --- | --- |
| `bge-m3` | 1.2 GB | 1024 | 8192 tokens | Yes, 100+ languages | The current choice. Chunks of 1400 characters fit comfortably. |
| `nomic-embed-text` (v1.5) | 274 MB | 768 | 2K tokens (Ollama tag) | No, English | Fast; for a Dutch site noticeably worse (`OLLAMA.md`). |
| `mxbai-embed-large` | 670 MB | 1024 | **512 tokens** | No, English | Too short: a chunk of 1400 characters plus heading path gets truncated. Avoid. |
| `snowflake-arctic-embed2` | 1.2 GB | 1024 | 8K tokens | Yes; tested on EN/FR/ES/IT/DE, Dutch not mentioned | A genuine alternative to `bge-m3`; no reason to switch without measuring. |
| `qwen3-embedding:0.6b` / `:4b` | 0.6 / 2.5 GB | up to 4096 (configurable) | 32K / 40K tokens | Yes, 100+ languages | Strong on multilingual benchmarks; 4096 dimensions make the brute-force cosine in `vectorSearch` four times as expensive as 1024. With fewer than 100k chunks that is no problem. |

Dimensions and maximum input are not all listed on the Ollama pages;
`ollama show <model>` gives *embedding length* and *context length*. For `bge-m3`
on this machine: 1024 and 8192.

### What happens when you switch embedding models

This is handled, but not completely.

- The store keeps the name under `meta.embedModel`; it is only written
  **at the end of a successful run** (`src/indexer.ts`).
- At the next startup, `needsRefresh()` compares the name with the config and
  `Indexer.run()` starts a **full reindex** as soon as they differ. The terminal
  reports `embedding model changed: A → B`.
- If that run breaks off halfway, the old name is still in `meta`, so the next
  startup does it again. Self-healing.
- **During** the reindex there are vectors from two models in `chunks`.
  `loadVectors()` in `src/store.ts` picks the most common dimension and ignores
  the rest — so with `bge-m3` (1024) → `nomic-embed-text` (768) you keep searching
  the old vectors at first and it flips over as soon as the new ones are in the
  majority. Question vectors with a different dimension produce zero vector hits;
  searching then silently falls back to BM25.
- **Not handled:** two models with **the same dimension**, e.g. `bge-m3` →
  `mxbai-embed-large` or `snowflake-arctic-embed2` (all 1024). Then the old and
  new vectors cannot be told apart and get compared with each other during the
  reindex. The scores are nonsense in that case, without any message, until the run
  finishes. So keep the app closed to visitors for a while, or run
  `npm run index -- --force` separately before you start the server.
- Switching **chat models** has no consequences for the index: one line in the
  config, restart, done.

## 4. Recommendations per situation

The rule from `OLLAMA.md` still holds: count on roughly twice the size of the chat
model in free memory, because the embedding model, the KV cache and the OS need
room as well.

### Laptop, ~16 GB

- **Embedding:** `bge-m3` (1.2 GB). Switching to `nomic-embed-text` saves ~1 GB,
  and that is not worth it if the site is in Dutch.
- **Chat, reference mode:** `qwen3:8b` with `think: false`, or `qwen2.5:7b` if you
  do not want to touch the code. Both ~5 GB.
- **Chat, page mode:** `gemma3:12b` (~8 GB) or `qwen3:14b` (~9.3 GB, thinking mode
  off). Tight; close other heavy programs. If it does not fit, set the UI to
  `?refs=true` by default — an 8B model handles that mode perfectly well.
- Do not do: `llama3.2:3b` or `qwen3:4b` in page mode. You get a page without
  structure and with half the citations.

### Workstation, ~32–64 GB

- **Embedding:** `bge-m3`.
- **Chat:** `mistral-small:24b` (14 GB) is the safe choice and the current
  default: no thinking mode, Dutch officially supported, good formatting, measured
  in `OLLAMA.md` (99 s per page, 29 s reference mode on this machine).
- **Worth trying:** `qwen3:30b-a3b-instruct-2507-q4_K_M` (19 GB). Faster per token
  than `mistral-small`, probably better at citations, no thinking mode. On 32 GB
  it is on the edge — this machine (32 GB) already swapped with `qwen2.5:32b` at
  19 GB. On 48–64 GB, no worries.
- On 64 GB: `qwen3:32b` (with `think: false`) or `gemma3:27b` are feasible too.
  The quality difference with the 30B-A3B is small; the speed difference is large.

### As good as possible, memory no object

- **Embedding:** `bge-m3` is still fine. If you want the very best, measure
  `qwen3-embedding:4b` alongside it; expect a gain on Dutch paraphrases, no gain
  on exact terms (BM25 already handles those).
- **Chat:** `qwen3:32b` or `qwen2.5:32b` in Q4 (20 GB) — or, if it really does not
  matter, `qwen3:32b-q8_0` (35 GB). Thinking mode off; this is not a reasoning
  task but a grounding-and-formatting task, and thinking only costs time and
  context. `qwen3.5:27b` and `gemma4:31b` are the candidates to measure against
  that baseline; whether they are better in page mode is not known.
- Then raise `numCtx` to 16384 and `topK` to 12 as well: a large model can handle
  more chunks without getting lost, and more chunks means less "I cannot find that
  here".

On this machine (32 GB, Ollama 0.33.2) the following are already available:
`bge-m3`, `nomic-embed-text`, `mistral-small:24b`, `qwen2.5:32b`, `gemma4:26b-mlx`,
`gemma3` (4b), `llama3.1:8b`, `llama3.2` (3b). No qwen3; you have to pull that
first.

## 5. Measuring for yourself which model is better for your site

A benchmark from the internet says nothing about your site, your language and this
prompt. This costs half an hour per model.

**1. Build a fixed question set.** Eight to ten questions, in a text file, in the
language of your visitors. Deliberately include:

- two questions whose answer is on a single page;
- two that need chunks from several pages;
- two with an exact term (error code, product name, command);
- two whose answer is **not** on the site — the model has to say so, not invent
  something;
- one in the other language (English on a Dutch site or the other way around).

**2. Check the retrieval first, separately from the model.** For every question:

```bash
curl -s 'http://127.0.0.1:4173/api/search?q=how+do+i+install+this' > /tmp/claude/search.json
```

Is the right page in the top 8? If not, the problem is with `embedModel`, `topK`
or the chunking, and the chat model changes nothing about it. Look at
`from.keyword` and `from.vector`: a hit that only comes in through BM25 is a sign
that the embedding model misses the paraphrase.

**3. Run the questions per chat model.** In `sitemind.config.json`, change only
`chat.model` and restart; the index stays in place. Run every question in both
modes (`?q=…` and `?q=…&refs=true`) and record per answer:

- **Grounded?** Is every claim in a chunk? Count the inventions.
- **Cited?** Does every paragraph (refs) or every section (page) have a citation,
  and does it point at the right chunk?
- **Language?** Answer in the language of the question, even with English sources?
- **"Not found"?** Does the model say so honestly for the two questions without an
  answer?
- **Formatting (page mode only)?** Does it use `steps`, `kv`, `callout`, `card`
  where they fit, or only `<h2>` and `<p>`? Look at the source of the rendered
  page; what `sanitize.js` removed is the difference between the raw stream and
  the DOM.
- **Time to first token and total time.** From the `done` event of `/api/ask`, or
  just a stopwatch. With a reasoning model: how long does the page stay empty?

A simple scorecard with 0/1 per criterion per question is enough; you are not
after decimals but after a winner.

**4. Watch the memory during the run.**

```bash
ps -Ao rss,comm > /tmp/claude/rss.txt
```

Look for `llama-server` (or `ollama`) in that file. If the total sits within a few
GB of your physical memory, the machine is swapping and the measured time no
longer means anything — then the model is too large, whatever its quality.

**5. Only then turn the knobs.** If a model wins but misses sources, raise `topK`
and `numCtx` together. If it invents things, lower `temperature` to 0.1. If it
falls back to English, that is a model choice, not a setting; the prompt
deliberately contains no example language.

If you switch **embedding models** in between, do that as a separate step: the app
then reindexes everything (§3), and you only measure anything meaningful once that
is done.
