# Model choice

Which Ollama models are candidates for this app, and how to pick one for *your*
site. This document is derived from the code (`src/answer.ts`, `src/ollama.ts`,
`src/search.ts`, `src/store.ts`, `src/indexer.ts`) and from the Ollama library;
where a number could not be established firmly, that is noted. Numbers about
memory are on-disk sizes of the default quantization (usually Q4_K_M) — resident
memory sits a little above that. Always check with `ollama show <model>` and
`ollama list` on your own machine; the library changes faster than this file.

See the [quick start](README.md#quick-start) for setup.

## 1. What the app asks of a model

There are two roles, each with its own requirements. Both are kept warm at the
same time, so the memory of both adds up.

### `embed.model` — indexing and searching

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

### `chat.model` — answering

- Gets an **English** system prompt and a user message with numbered chunks and
  the question. Has to answer in the language of the question (`Write in the same
  language as the question.` — deliberately without an example language, see
  `CLAUDE.md`). Small models slide off here into English, or into the English of
  the chunks.
- Has to stay strictly with the chunks and **cite every claim** with `[n]`
  (reference mode) or `<a class="ref" href="#source-N">N</a>` (page mode). Leaving
  out citations is the most common failure of small models.
- In **page mode** (the default) it also has to use a fixed vocabulary of ~20 tags
  and ~25 CSS classes from `src/prompts/page-render.md` correctly, produce no markdown
  and no code fences, and start with `<article class="doc">`. Everything outside
  that vocabulary is filtered away by `sanitize.js`, so it never goes wrong — but
  a model that does not pick up the classes produces a flat page with only
  headings and paragraphs. This is the mode that makes the difference between an
  8B and a 24B model.
- Runs with `temperature: 0.2` and without `num_predict`: the model decides for
  itself when it is done.

### The context window: `numCtx` = 8192

`selectContext()` in `src/answer.ts` measures everything with `tokenCost()`:
about 3 bytes per token for running text, up to twice as many tokens for text
dense with punctuation and digits (tables, id lists, JSON). It first reserves
`chat.maxTokens` (1500) for the answer, then the system prompt, the question and
a little message overhead; what is left is for passages, each counted with its
metadata block. Measured with the shipped prompts and 1,400-character passages
(`chunk.targetChars`):

| `numCtx` | Mode | System prompt (token estimate) | Passages that fit |
| --- | --- | --- | --- |
| 8192 | Page | ≈ 9,500 bytes → ≈ 3,200 tokens | 5 |
| 8192 | Reference | ≈ 3,400 bytes → ≈ 1,150 tokens | 8 |
| 16384 | Page | ≈ 9,500 bytes → ≈ 3,200 tokens | 18 |
| 16384 | Reference | ≈ 3,400 bytes → ≈ 1,150 tokens | 22 |

So at the defaults page mode does **not** fit all `topK: 8` passages: the last
three are dropped before the model sees them. Two consequences:

- **For page mode, raise `numCtx` to 16384** if the model has the memory for
  it. Then `topK` 8 fits with room to spare, and 12 does too.
- **Dense content fits fewer passages.** A Confluence table or a Jira export
  costs up to twice the tokens of prose for the same bytes, so the counts above
  are an upper bound for such a source.

The estimate is deliberately on the high side: underestimating costs the
instructions (Ollama truncates from the front, vLLM refuses with HTTP 400),
overestimating costs one passage.

A reasoning model would write its thoughts into this window too; see §2.

Every model in the table below has a window of at least 16K, so `numCtx` is never
the model's limit — it is the knob you turn yourself. A larger window costs memory
(the KV cache grows linearly with it); at 8192 that is a few hundred MB up to
~1 GB, depending on the model.

## 2. Chat models

### Reasoning models: read this first

Since Ollama 0.9, models with the capability `thinking` put their reasoning in
a separate field, `message.thinking`, and that is **on by default**, through the
API as well. Left alone that means a page that stays empty while the model
thinks (indistinguishable from a hang for the visitor), and reasoning that eats
the context window and the `maxTokens` budget.

SiteMind switches it off where it can:

- **Ollama:** `src/ollama.ts` sends `think: false` to every model that lists the
  `thinking` capability (`ollama show <model>`, under *Capabilities*). Not to
  other models: there Ollama answers `think` with HTTP 400.
- **OpenAI-compatible servers** (vLLM, llama.cpp): `chat_template_kwargs:
  { enable_thinking: false }` goes along by default; a server that refuses the
  field is asked again without it.
- **What still gets through** is caught, not shown: a leading
  `<think>…</think>` block in the content is held back, reasoning fields are
  counted but never rendered, and an answer that is only reasoning ends in an
  error that names the setting to change.

Still the cleanest choice is a variant without thinking mode, such as
`qwen3:4b-instruct-2507-*` or `qwen3:30b-a3b-instruct-2507-*`: nothing to switch
off, and no reasoning tokens spent by a server that ignores the switch.

### Candidates

Memory = on-disk size of the default tag in the Ollama library (September 2026);
resident adds ~10–20% on top, plus the KV cache. "Dutch" is a judgment based on
the officially supported languages and local testing, not on a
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
| `qwen2.5:32b` | ~19 GB | 32K | No | Very good | Good | Tidiest citations, but swapped on 32 GB |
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
  32B there is no instruct-only variant. `qwen3:8b` works, because the app
  switches thinking off per request (§2).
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
| `nomic-embed-text` (v1.5) | 274 MB | 768 | 2K tokens (Ollama tag) | No, English | Fast; for a Dutch site noticeably worse. |
| `mxbai-embed-large` | 670 MB | 1024 | **512 tokens** | No, English | Too short: a chunk of 1400 characters plus heading path gets truncated. Avoid. |
| `snowflake-arctic-embed2` | 1.2 GB | 1024 | 8K tokens | Yes; tested on EN/FR/ES/IT/DE, Dutch not mentioned | A genuine alternative to `bge-m3`; no reason to switch without measuring. |
| `qwen3-embedding:0.6b` / `:4b` | 0.6 / 2.5 GB | up to 4096 (configurable) | 32K / 40K tokens | Yes, 100+ languages | Strong on multilingual benchmarks; 4096 dimensions make the brute-force cosine in `vectorSearch` four times as expensive as 1024. With fewer than 100k chunks that is no problem. |

Dimensions and maximum input are not all listed on the Ollama pages;
`ollama show <model>` gives *embedding length* and *context length*. For `bge-m3`
that is 1024 and 8192.

### What happens when you switch embedding models

The app never re-indexes on its own: content only changes when it is pushed.
Switching the embedding model is therefore a change to the config **plus a
re-push of every source**.

- Every page records which model made its vectors (`pages.embed_model`), and
  vector search only reads vectors of the model in the config. Old vectors are
  never compared with new ones, also not when both models have the same
  dimension (e.g. `bge-m3` → `snowflake-arctic-embed2`, both 1024).
- After the switch, a page that has not been pushed again has no vectors for
  the new model. Vector search does not find it until it is re-pushed; keyword
  search still does. So re-push everything right after switching
  (`node scripts/upload.js --source <id> <export>` per source).
- The re-push re-embeds every item even when its content is unchanged: a
  different embedding model always counts as "needs work". `--force` is not
  needed.
- **Same name, different model:** if a model under the same name starts to
  return a different number of dimensions, the upload of that page is refused
  with a message that says what to do (`embedDim:<model>` is pinned in the
  index). Same name *and* same dimension but different weights cannot be
  detected — give a new model a new name.
- Switching **chat models** has no consequences for the index: one line in the
  config, restart, done.

## 4. Recommendations per situation

Count on roughly twice the size of the chat
model in free memory, because the embedding model, the KV cache and the OS need
room as well.

### Laptop, ~16 GB

- **Embedding:** `bge-m3` (1.2 GB). Switching to `nomic-embed-text` saves ~1 GB,
  and that is not worth it if the site is in Dutch.
- **Chat, reference mode:** `qwen3:8b` (thinking is switched off by the app) or
  `qwen2.5:7b`. Both ~5 GB.
- **Chat, page mode:** `gemma3:12b` (~8 GB) or `qwen3:14b` (~9.3 GB, thinking mode
  off). Tight; close other heavy programs. If it does not fit, set the UI to
  `?refs=true` by default — an 8B model handles that mode perfectly well.
- Do not do: `llama3.2:3b` or `qwen3:4b` in page mode. You get a page without
  structure and with half the citations.

### Workstation, ~32–64 GB

- **Embedding:** `bge-m3`.
- **Chat:** `mistral-small:24b` (14 GB) is the safe choice and the current
  default: no thinking mode, Dutch officially supported, good formatting
  (measured on a 32 GB laptop: 99 s per page, 29 s in reference mode).
- **Worth trying:** `qwen3:30b-a3b-instruct-2507-q4_K_M` (19 GB). Faster per token
  than `mistral-small`, probably better at citations, no thinking mode. On 32 GB
  it is on the edge — a 32 GB machine already swapped with `qwen2.5:32b` at
  19 GB. On 48–64 GB, no worries.
- On 64 GB: `qwen3:32b` or `gemma3:27b` are feasible too.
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
curl -s 'http://127.0.0.1:4173/api/search?q=how+do+i+install+this' > search.json
```

Is the right page in the top 8? If not, the problem is with `embed.model`, `topK`
or the chunking, and the chat model changes nothing about it. Look at
`from.keyword` and `from.vector`: a hit that only comes in through BM25 is a sign
that the embedding model misses the paraphrase.

**3. Run the questions per chat model.** Change only the chat model
(`SITEMIND_CHAT_MODEL` in `.env`, or `chat.model` in `sitemind.config.json`) and
restart; the index stays in place. Run every question in both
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
ps -Ao rss,comm > rss.txt
```

Look for `llama-server` (or `ollama`) in that file. If the total sits within a few
GB of your physical memory, the machine is swapping and the measured time no
longer means anything — then the model is too large, whatever its quality.

**5. Only then turn the knobs.** If a model wins but misses sources, raise `topK`
and `numCtx` together. If it invents things, lower `temperature` to 0.1. If it
falls back to English, that is a model choice, not a setting; the prompt
deliberately contains no example language.

If you switch **embedding models** in between, do that as a separate step: every
source has to be pushed again (§3), and you only measure anything meaningful once
that is done.
