# Ollama

This app does no AI work itself. Everything "smart" goes to a local Ollama server,
so that server has to be running before SiteMind can do anything useful.

## What Ollama is used for

The app talks to two models, each in its own phase:

| Phase | Model | Endpoint | What happens |
| --- | --- | --- | --- |
| **Indexing** | `embedModel` (`bge-m3`) | `POST /api/embed` | Every text chunk of every crawled page is turned into a vector. This is the heavy work at startup: with 60 pages that is easily a few hundred embed calls. |
| **Searching** | `embedModel` | `POST /api/embed` | The user's question is translated into the same vector space, so we can compare it with the chunks. One call per question. |
| **Answering** | `chatModel` (`mistral-small:24b`) | `POST /api/chat` (streaming) | The best-matching chunks go into the prompt, numbered; the model writes a complete page out of them (the default) or a single answer with citations (`?refs=true`). |

Crawling and parsing the HTML is done by the app itself, without a model — Ollama
only comes into play once there is text to embed.

## Installing

```bash
brew install ollama          # or: https://ollama.com/download
```

On macOS the download installs `Ollama.app`; Homebrew gives you only the CLI. Both
provide the same server on port `11434`.

## Starting

Pick one way — two servers at once collide on the port.

**1. The desktop app (macOS/Windows)**

Start `Ollama.app`. The server then runs in the menu bar and from then on starts
with your user session. This is the easiest option on a work machine, and the way
this machine does it right now.

**2. In a terminal — handy while developing, because you see the logs**

```bash
ollama serve
```

Leave this window open; `Ctrl+C` stops the server.

**3. As a background service (Homebrew)**

```bash
brew services start ollama    # starts now and at every login
brew services stop ollama
brew services list            # status
```

**Checking that it works:**

```bash
curl http://127.0.0.1:11434/api/version
# {"version":"0.33.2"}
```

## Pulling models

Without the models the app does start, but it refuses to index and to answer —
with a message telling you which `ollama pull` you are missing.

```bash
ollama pull bge-m3              # embeddings, ~1.2 GB, 1024 dimensions, multilingual
ollama pull mistral-small:24b   # answer generation, ~14 GB
ollama list                     # what you already have
```

Mind the **memory budget**: the app keeps both models warm at the same time, so
you need room for the embedding model *and* the chat model. On a 32 GB machine
with `qwen2.5:32b` (20.7 GB resident) plus `bge-m3` there was 64 MB free in
practice; the system started swapping and generation dropped to a few characters
per second. The same question with `mistral-small:24b`: 99 seconds for a complete
page, 29 seconds in reference mode. Count on roughly twice the size of the chat
model in free memory, and measure it yourself with `ps -Ao rss,comm | grep
llama-server` when it feels slow.

| Model | Size | Suitable for |
| --- | --- | --- |
| `mistral-small:24b` | ~14 GB | The default. Good formatting, fits in 32 GB. |
| `qwen2.5:32b` | ~19 GB | Slightly tidier citations, but only with ample memory. |
| `gemma3` | ~3.3 GB | Works on a light machine; citations get sloppier. |
| `llama3.1:8b` | ~4.9 GB | Fastest option; regularly drops a citation. |

Page mode asks more of the model than reference mode: it not only has to be
correct, it also has to apply a fixed vocabulary of HTML classes correctly. On a
small model that produces flatter pages — it falls back to headings and paragraphs
only. Anything outside the vocabulary is filtered out while rendering, so it never
goes wrong; it just gets boring. For `?refs=true` a smaller model is perfectly
sufficient.

For `embedModel`, `nomic-embed-text` (~274 MB) is the lightweight alternative. It
is faster but English-only — for a Dutch site `bge-m3` is clearly better.

> If you switch embedding models, the app automatically reindexes everything.
> Vectors from different models cannot be compared with one another, so half an
> index would quietly produce nonsense.

## How the app connects

At startup, `npm start` goes through this sequence:

1. **Wait for the server** — the app polls `/api/version` until Ollama answers,
   for at most `chat.startupTimeoutMs` (30 s by default). That way SiteMind and
   `ollama serve` may start at the same time without a race.
2. **Check the models** — `/api/tags` has to know both `embedModel` and
   `chatModel`. If one is missing, the error message names the right
   `ollama pull` command.
3. **Warm up** — both models are loaded with a minimal request (`chat.warmup`,
   `true` by default). Without this, the first page of the index — and the user's
   first question — pays the model's load time, which with a 32B model can be
   tens of seconds.
4. **Only then index** — crawling never starts before step 3 succeeds, because
   without embeddings there is nothing to index.

If the connection fails, **the app does not stop**. The site stays reachable, the
UI shows a red bar at the bottom with the reason, and the server tries again every
15 seconds. As soon as Ollama comes up, the bar disappears and indexing starts
after all. The "Reconnect" button in that bar forces an attempt; so does:

```bash
curl -X POST http://127.0.0.1:4173/api/ollama/reconnect
```

The current status is always in `GET /api/status` under `ollama`:

```json
{
  "ok": true,
  "host": "http://127.0.0.1:11434",
  "version": "0.33.2",
  "chatModel": "mistral-small:24b",
  "embedModel": "bge-m3",
  "message": "Connected to Ollama 0.33.2"
}
```

## Settings

In `sitemind.config.json`:

```jsonc
"chat": {
  "host": "http://127.0.0.1:11434",
  "model": "mistral-small:24b",
  "temperature": 0.2,      // keep it low: we want citation, not invention
  "numCtx": 8192,          // context window; determines how many chunks fit
  "startupTimeoutMs": 30000,
  "keepAlive": "10m",      // how long Ollama keeps the model loaded
  "warmup": true
},
"embed": {
  "host": "http://127.0.0.1:11434",
  "model": "bge-m3"
}
```

`keepAlive` is sent with *every* request, so the models stay warm between
questions too. A string has to be a duration *with* a unit (`"10m"`, `"30s"`); a
number counts as seconds. If you want to keep the models loaded indefinitely, use
`-1` **without quotes** — fast, but it holds on to memory. `"0"` unloads them
again right away.

Watch out: `"-1"` *with* quotes is not a valid duration. Ollama then answers
*every* request with `HTTP 400: missing unit in duration "-1"`. The app has
recently started checking this while loading the config, because the message you
used to get ("Start the server with `ollama serve`") pointed the wrong way while
Ollama was running just fine.

Older versions had one `"ollama"` section with `chatModel` and `embedModel`; the
app now refuses that section at startup and names the two that replace it.

If Ollama runs somewhere else, you do not have to touch the config: the app
follows the same env var as the Ollama CLI.

```bash
OLLAMA_HOST=192.168.1.20:11434 npm start
```

A value without a scheme (`host:port`) is completed to `http://…`.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Cannot reach Ollama at http://127.0.0.1:11434` | The server is not running. Start `Ollama.app` or `ollama serve`, or check with `curl http://127.0.0.1:11434/api/version`. |
| `Missing Ollama models: …` | Do the `ollama pull` it names. Mind the tag: `qwen2.5` and `qwen2.5:32b` are different downloads. |
| `listen tcp 127.0.0.1:11434: bind: address already in use` | A server is already running — usually `Ollama.app` alongside your `ollama serve`. Pick one. |
| The first question takes very long, then it is fast | The model was loaded after all. Set `warmup` to `true` and raise `keepAlive`. |
| Answers are missing `[n]` citations | The chat model is too small for the instruction. Take `qwen2.5:32b` or `mistral-small:24b`. |
| Indexing is slow | Normal: every page produces several embed calls. Lower `maxPages` to start with, or take `nomic-embed-text`. |
| The answer skips half the sources | `numCtx` is too small for `search.topK` chunks; the app truncates the context. Raise `numCtx` or lower `topK`. |
| Ollama keeps unloading one model | This app keeps two of them warm at once. On a tight machine a smaller chat model helps more than fiddling with `OLLAMA_MAX_LOADED_MODELS`. |

## Useful env vars of Ollama itself

You set these on the server (so before `ollama serve`), not in our config:

| Variable | What for |
| --- | --- |
| `OLLAMA_HOST` | Address the server listens on, e.g. `0.0.0.0:11434` to make it available on the network. Our app reads the same variable to know where to go. |
| `OLLAMA_MODELS` | Directory where models are kept — handy when your system disk fills up. |
| `OLLAMA_KEEP_ALIVE` | Default value for keeping models warm. Our app sends its own `keepAlive` with every request and therefore overrides this. |
| `OLLAMA_MAX_LOADED_MODELS` | How many models may be in memory at once. We use two. |
| `OLLAMA_NUM_PARALLEL` | Number of concurrent requests per model. Higher can speed up indexing on a GPU, but costs memory. Set `server.embedConcurrency` in our config to the same number (see docs/CONFIGURATION.md); on a CPU leave both alone. |

Example: putting Ollama on the network and models on an external disk.

```bash
OLLAMA_HOST=0.0.0.0:11434 OLLAMA_MODELS=/Volumes/data/ollama ollama serve
```

If you open Ollama up like that, restrict it to a trusted network: the API has no
authentication.
