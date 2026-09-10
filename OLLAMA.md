# Ollama

Deze app doet zelf geen AI-werk. Alles wat "slim" is gaat naar een lokale
Ollama-server, en die moet dus draaien voordat SiteMind iets nuttigs kan doen.

## Waar Ollama voor gebruikt wordt

De app praat met twee modellen, elk in een eigen fase:

| Fase | Model | Endpoint | Wat er gebeurt |
| --- | --- | --- | --- |
| **Indexeren** | `embedModel` (`bge-m3`) | `POST /api/embed` | Elk tekstfragment van elke gecrawlde pagina wordt omgezet naar een vector. Dit is het zware werk bij het opstarten: bij 60 pagina's zijn dat al gauw een paar honderd embed-aanroepen. |
| **Zoeken** | `embedModel` | `POST /api/embed` | De vraag van de gebruiker wordt naar dezelfde vectorruimte vertaald, zodat we hem met de fragmenten kunnen vergelijken. Eén aanroep per vraag. |
| **Antwoorden** | `chatModel` (`mistral-small:24b`) | `POST /api/chat` (streaming) | De best passende fragmenten gaan genummerd de prompt in; het model schrijft er een complete pagina van (standaard) of één antwoord met bronverwijzingen (`?refs=true`). |

Het crawlen en parsen van de HTML doet de app zelf, zonder model — Ollama komt
er pas aan te pas zodra er tekst is om te embedden.

## Installeren

```bash
brew install ollama          # of: https://ollama.com/download
```

Op macOS installeert de download `Ollama.app`; Homebrew geeft je alleen de CLI.
Beide leveren dezelfde server op poort `11434`.

## Starten

Kies één manier — twee servers tegelijk botsen op de poort.

**1. De desktop-app (macOS/Windows)**

Start `Ollama.app`. De server draait dan in de menubalk en start voortaan mee
met je gebruikerssessie. Dit is de makkelijkste optie op een werkmachine, en de
manier waarop deze machine het nu doet.

**2. In een terminal — handig bij ontwikkelen, want je ziet de logs**

```bash
ollama serve
```

Laat dit venster openstaan; `Ctrl+C` stopt de server.

**3. Als achtergrondservice (Homebrew)**

```bash
brew services start ollama    # start nu én bij elke login
brew services stop ollama
brew services list            # status
```

**Controleren of het werkt:**

```bash
curl http://127.0.0.1:11434/api/version
# {"version":"0.33.2"}
```

## Modellen ophalen

Zonder de modellen start de app wel, maar weigert hij te indexeren en te
antwoorden — met een melding die vertelt welke `ollama pull` je mist.

```bash
ollama pull bge-m3              # embeddings, ~1,2 GB, 1024 dimensies, meertalig
ollama pull mistral-small:24b   # antwoordgeneratie, ~14 GB
ollama list                     # wat je al hebt
```

Let op het **geheugenbudget**: de app houdt beide modellen tegelijk warm, dus je
hebt ruimte nodig voor embed- én chatmodel. Op een 32 GB-machine met
`qwen2.5:32b` (20,7 GB resident) plus `bge-m3` bleef er in de praktijk 64 MB
vrij; het systeem ging swappen en de generatie zakte in tot een paar tekens per
seconde. Dezelfde vraag met `mistral-small:24b`: 99 seconden voor een volledige
pagina, 29 seconden in referentiemodus. Reken op ongeveer twee keer de grootte
van het chatmodel aan vrij geheugen, en meet zelf met `ps -Ao rss,comm | grep
llama-server` als het traag aanvoelt.

| Model | Grootte | Geschikt voor |
| --- | --- | --- |
| `mistral-small:24b` | ~14 GB | Standaard. Goede opmaak, past op 32 GB. |
| `qwen2.5:32b` | ~19 GB | Iets netter in citaties, maar alleen met ruim geheugen. |
| `gemma3` | ~3,3 GB | Werkt op een lichte machine; citaties worden slordiger. |
| `llama3.1:8b` | ~4,9 GB | Snelste optie; laat regelmatig een verwijzing weg. |

Pagina-modus vraagt meer van het model dan referentiemodus: het moet niet alleen
kloppen, maar ook een vaste vocabulaire aan HTML-klassen correct toepassen. Op
een klein model levert dat vlakkere pagina's op — het valt terug op alleen
kopjes en alinea's. Wat er buiten de vocabulaire valt, wordt er bij het renderen
uitgefilterd, dus fout gaat het nooit; saai wel. Voor `?refs=true` volstaat een
kleiner model prima.

Voor `embedModel` is `nomic-embed-text` (~274 MB) het lichte alternatief. Het is
sneller maar Engelstalig — voor een Nederlandse site is `bge-m3` duidelijk beter.

> Wissel je van embedding-model, dan herindexeert de app automatisch volledig.
> Vectoren van verschillende modellen zijn niet met elkaar te vergelijken, dus
> een halve index zou stilletjes onzin opleveren.

## Hoe de app zich koppelt

`npm start` doorloopt bij het opstarten deze volgorde:

1. **Wachten op de server** — de app pollt `/api/version` tot Ollama antwoordt,
   maximaal `chat.startupTimeoutMs` (standaard 30 s). Zo mogen SiteMind en
   `ollama serve` tegelijk starten zonder race.
2. **Modellen controleren** — `/api/tags` moet zowel `embedModel` als
   `chatModel` kennen. Ontbreekt er één, dan noemt de foutmelding het juiste
   `ollama pull`-commando.
3. **Warmdraaien** — beide modellen worden met een minimaal verzoek ingeladen
   (`chat.warmup`, standaard `true`). Zonder dit betaalt de eerste pagina van
   de index — en de eerste vraag van de gebruiker — de laadtijd van het model,
   wat bij een 32B-model tientallen seconden kan zijn.
4. **Pas dán indexeren** — het crawlen start nooit vóór stap 3 slaagt, want
   zonder embeddings valt er niets te indexeren.

Lukt de koppeling niet, dan **stopt de app niet**. De site blijft bereikbaar, de
UI toont onderin een rode balk met de reden, en de server probeert het elke 15
seconden opnieuw. Zodra Ollama opkomt, verdwijnt de balk en begint het
indexeren alsnog. De knop "Opnieuw verbinden" in die balk forceert een poging;
hetzelfde doet:

```bash
curl -X POST http://127.0.0.1:4173/api/ollama/reconnect
```

De actuele status staat altijd in `GET /api/status` onder `ollama`:

```json
{
  "ok": true,
  "host": "http://127.0.0.1:11434",
  "version": "0.33.2",
  "chatModel": "mistral-small:24b",
  "embedModel": "bge-m3",
  "message": "Verbonden met Ollama 0.33.2"
}
```

## Instellingen

In `sitemind.config.json`:

```jsonc
"ollama": {
  "host": "http://127.0.0.1:11434",
  "embedModel": "bge-m3",
  "chatModel": "mistral-small:24b",
  "temperature": 0.2,      // laag houden: we willen citeren, niet fantaseren
  "numCtx": 8192,          // contextvenster; bepaalt hoeveel fragmenten passen
  "startupTimeoutMs": 30000,
  "keepAlive": "10m",      // hoe lang Ollama de modellen ingeladen houdt
  "warmup": true
}
```

`keepAlive` gaat mee met élk verzoek, dus de modellen blijven ook tussen vragen
door warm. Een string moet een duur mét eenheid zijn (`"10m"`, `"30s"`); een
getal telt als seconden. Wil je de modellen onbeperkt geladen houden, gebruik
dan `-1` **zonder aanhalingstekens** — snel, maar het houdt geheugen bezet.
`"0"` lost ze meteen weer op.

Let op: `"-1"` mét aanhalingstekens is géén geldige duur. Ollama antwoordt dan
op élk verzoek met `HTTP 400: missing unit in duration "-1"`. De app controleert
dit sinds kort bij het laden van de config, want de melding die je anders kreeg
("Start de server met `ollama serve`") wees de verkeerde kant op terwijl Ollama
gewoon draaide.

Draait Ollama ergens anders, dan hoef je de config niet aan te raken: de app
volgt dezelfde env-var als de Ollama-CLI.

```bash
OLLAMA_HOST=192.168.1.20:11434 npm start
```

Een waarde zonder schema (`host:poort`) wordt aangevuld tot `http://…`.

## Problemen oplossen

| Symptoom | Oorzaak en oplossing |
| --- | --- |
| `Kan Ollama niet bereiken op http://127.0.0.1:11434` | Server draait niet. Start `Ollama.app` of `ollama serve`, of controleer met `curl http://127.0.0.1:11434/api/version`. |
| `Ontbrekende Ollama-modellen: …` | Doe de genoemde `ollama pull`. Let op de tag: `qwen2.5` en `qwen2.5:32b` zijn verschillende downloads. |
| `listen tcp 127.0.0.1:11434: bind: address already in use` | Er draait al een server — meestal `Ollama.app` naast je `ollama serve`. Kies er één. |
| Eerste vraag duurt heel lang, daarna snel | Het model werd alsnog ingeladen. Zet `warmup` op `true` en verhoog `keepAlive`. |
| Antwoorden missen `[n]`-verwijzingen | Het chatmodel is te klein voor de instructie. Neem `qwen2.5:32b` of `mistral-small:24b`. |
| Indexeren gaat traag | Normaal: elke pagina levert meerdere embed-aanroepen op. Verlaag `maxPages` om te beginnen, of neem `nomic-embed-text`. |
| Antwoord slaat de helft van de bronnen over | `numCtx` is te klein voor `search.topK` fragmenten; de app kapt de context af. Verhoog `numCtx` of verlaag `topK`. |
| Ollama laadt steeds één model uit | Deze app houdt er twee tegelijk warm. Op een krappe machine helpt een kleiner chatmodel meer dan sleutelen aan `OLLAMA_MAX_LOADED_MODELS`. |

## Nuttige env-vars van Ollama zelf

Deze zet je op de server (dus vóór `ollama serve`), niet in onze config:

| Variabele | Waarvoor |
| --- | --- |
| `OLLAMA_HOST` | Adres waarop de server luistert, bv. `0.0.0.0:11434` om hem op het netwerk beschikbaar te maken. Onze app leest dezelfde variabele om te weten waar hij moet zijn. |
| `OLLAMA_MODELS` | Map waar modellen worden bewaard — handig als je systeemschijf vol loopt. |
| `OLLAMA_KEEP_ALIVE` | Standaardwaarde voor het warm houden van modellen. Onze app stuurt zijn eigen `keepAlive` per verzoek mee en overschrijft dit dus. |
| `OLLAMA_MAX_LOADED_MODELS` | Hoeveel modellen tegelijk in het geheugen mogen. Wij gebruiken er twee. |
| `OLLAMA_NUM_PARALLEL` | Aantal gelijktijdige verzoeken per model. Hoger kan het indexeren versnellen, maar kost geheugen. |

Voorbeeld: Ollama op het netwerk zetten en modellen op een externe schijf.

```bash
OLLAMA_HOST=0.0.0.0:11434 OLLAMA_MODELS=/Volumes/data/ollama ollama serve
```

Zet je Ollama zo open, beperk hem dan tot een vertrouwd netwerk: de API kent
geen authenticatie.
