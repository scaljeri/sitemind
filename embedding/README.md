# The embedding endpoint

SiteMind talks to two model servers. One writes answers. This is the other one:
it turns text into vectors, and without it the app can only match literal words.

They can be the same server, and by default they are — a local Ollama serving
both a chat model and an embedding model. They can also be two machines. This
folder is about running the embedding half on its own.

## What it actually does

Two things, and the second one surprises people.

**Every chunk of uploaded content is embedded once**, when it arrives. That is
the expensive part of an upload.

**Every question is embedded again, at the moment it is asked.** The question has
to land in the same vector space as the chunks, or comparing them means nothing.
So a ready-made index does not remove the need for this endpoint — it only
removes the *indexing* from the critical path, not the *asking*.

That is why `"embed": null` in the config is a real decision and not an
optimization. It switches vector search off entirely and leaves keyword search
(BM25) alone. The app says so out loud at startup, and if the Node build also
lacks FTS5 it warns separately, because those two together leave nothing to
search with.

## Choosing a model

| model | dimensions | download | notes |
| --- | --- | --- | --- |
| `bge-m3` | 1024 | 1.2 GB | The default. Multilingual, long context. Measured here. |
| `nomic-embed-text` | 768 | 274 MB | Much smaller and faster. English-leaning. Measured here. |
| `mxbai-embed-large` | 1024 | ~670 MB | Same dimension as bge-m3 — see the warning below. |
| `all-minilm` | 384 | ~45 MB | Tiny. Fine for English notes, weak across languages. |

Check any model's dimension yourself before committing to it:

```bash
curl -s http://localhost:11434/api/embed \
  -d '{"model":"bge-m3","input":"test"}' \
  | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(JSON.parse(s).embeddings[0].length))"
```

**Multilingual matters if your content is.** A Dutch question against Dutch
documentation needs a model trained on more than English, or the semantic half
of the search quietly underperforms while keyword search carries it.

### Changing the model later is not free

Vectors made by one model mean nothing to another. The app knows this and
protects you in two ways:

- `pages.embed_model` records which model made each page's vectors, and search
  only compares vectors from the model currently configured. Nothing garbage
  gets mixed in.
- On upload, an item whose stored vectors came from a different model is
  reprocessed even if its content is unchanged.

So the migration is: change the model, re-upload everything. Until you do, pages
embedded with the old model are invisible to vector search — they are still
there, still findable by keyword, but the semantic half skips them.

**Two different models can share a dimension** (`bge-m3` and `mxbai-embed-large`
are both 1024). Nothing about the shape of a vector reveals which model made it,
which is exactly why the model name is recorded rather than inferred.

## Running it

### 1. Local Ollama — the simple case

```bash
ollama pull bge-m3
ollama serve
```

That is the default the app expects: `http://127.0.0.1:11434`. Nothing to
configure.

### 2. This image — a dedicated container

The `Dockerfile` here is Ollama with the model already inside, so the container
starts ready instead of downloading on first use.

```bash
docker build -t sitemind-embed .
docker run -d -p 11435:11434 --name sitemind-embed sitemind-embed
```

A different model, without editing the file:

```bash
docker build --build-arg MODEL=nomic-embed-text -t sitemind-embed .
```

Two choices baked in and worth knowing about. `OLLAMA_HOST=0.0.0.0` because
127.0.0.1 inside a container is reachable only by the container itself, which
from outside looks exactly like a service that failed to start. And
`OLLAMA_KEEP_ALIVE=-1` so the model stays resident: embedding requests are short
and frequent, and paying the load time on every batch is wasteful.

> **Not yet verified.** This image has not been built — the Docker daemon was not
> running when it was written. The `serve &` / wait / `pull` sequence is the
> standard way to bake a model in, but treat the first build as a test.

### 3. An OpenAI-compatible server — TEI, vLLM, Infinity

The app speaks two protocols and picks between them itself, so any server
exposing `/v1/embeddings` works.

Text Embeddings Inference is the specialist option — it does nothing but
embeddings, and does them fast on a GPU:

```bash
docker run -d --gpus all -p 8080:80 \
  -v "$PWD/models:/data" \
  ghcr.io/huggingface/text-embeddings-inference:latest \
  --model-id BAAI/bge-m3
```

vLLM makes sense if you are already running it for the chat model:

```bash
vllm serve BAAI/bge-m3 --task embed --port 8000
```

Point the app at either with `protocol: "openai"` in the config, or leave it on
`auto` and let it work that out.

**One trap with `auto`.** Detection checks `/api/version` before `/v1/models`,
because Ollama serves an OpenAI-compatible layer as well. If it guessed "openai"
against a real Ollama, nothing would visibly break — `keep_alive` and the
capability check would just silently stop being sent. Hence the order. Set
`protocol` explicitly when you know.

## Downloading models

**Ollama** pulls by name and stores under `~/.ollama/models`:

```bash
ollama pull bge-m3
ollama list
ollama rm nomic-embed-text
```

Inside the container that path is `/root/.ollama`. Mount a volume there if you
would rather download once and share it between containers than bake the model
into the image.

**Hugging Face**, for TEI or vLLM:

```bash
pip install -U "huggingface_hub[cli]"
hf download BAAI/bge-m3 --local-dir ./models/bge-m3
```

An air-gapped machine can take that directory along; both TEI and vLLM accept a
local path where they accept a model id.

## Pointing SiteMind at it

In `sitemind.config.json`:

```json
"embed": {
  "host": "http://127.0.0.1:11435",
  "model": "bge-m3",
  "protocol": "auto",
  "keepAlive": "10m"
}
```

Or from the environment, which is what you want in a container:

```bash
SITEMIND_EMBED_HOST=http://embed:11434
SITEMIND_EMBED_MODEL=bge-m3
```

**The specific variable beats the general one.** `OLLAMA_HOST` fills in whatever
nobody set explicitly; `SITEMIND_EMBED_HOST` names this endpoint and wins. That
distinction exists because it once went wrong: pointing at a remote embedder
while a local Ollama sat in `OLLAMA_HOST` embedded against the wrong server, with
no message and vectors that meant nothing.

## Checking that it works

```bash
curl -s http://localhost:11435/api/embed -d '{"model":"bge-m3","input":"test"}' | head -c 120
```

Then start the app. It says which endpoint and protocol it settled on:

```
  chat: Ollama at http://127.0.0.1:11434.
  embed: Ollama at http://127.0.0.1:11435.
```

If the model is missing the app lists what the server does have, rather than
guessing — a wrongly guessed embedding model produces vectors that mean nothing,
and nothing downstream would tell you.

## What to expect for performance

Measured on an M2 Pro (32 GB), `bge-m3` through Ollama:

| | |
| --- | --- |
| one chunk, model warm | ~43 ms |
| first request after loading | ~1.4 s |

Uploads batch 16 chunks per request, so a 4000-item export is minutes rather
than hours — and only the first time, since unchanged items are skipped on later
runs.

Embedding is small work compared to generating an answer. Moving it to another
machine trades local speed for a network round trip on every chunk, which is
rarely worth it. Move the **chat** model first if you are moving anything.
