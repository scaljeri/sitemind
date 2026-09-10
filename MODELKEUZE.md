# Modelkeuze

Welke Ollama-modellen komen voor deze app in aanmerking, en hoe kies je er
een voor jóuw site. Dit document is afgeleid uit de code (`src/answer.ts`,
`src/ollama.ts`, `src/search.ts`, `src/store.ts`, `src/indexer.ts`) en uit de
Ollama-bibliotheek; waar een getal niet hard te krijgen was staat dat erbij.
Getallen over geheugen zijn schijfgroottes van de standaard-kwantisatie
(meestal Q4_K_M) — het residente geheugen ligt daar iets boven. Controleer
altijd met `ollama show <model>` en `ollama list` op je eigen machine; de
bibliotheek verandert sneller dan dit bestand.

Zie `OLLAMA.md` voor het installeren en koppelen; hier gaat het alleen om de
keuze.

## 1. Wat de app van een model vraagt

Er zijn twee rollen, met elk hun eigen eisen. Ze worden allebei tegelijk warm
gehouden, dus het geheugen van beide telt op.

### `embedModel` — indexeren en zoeken

- Krijgt per fragment de tekst mét kopjespad (`embeddableText`), ~1400 tekens.
  Dat is grofweg 350–500 tokens; Nederlands tokeniseert iets ongunstiger dan
  Engels. Het model moet dat zonder afkappen aankunnen — Ollama kapt stilletjes
  af op de maximale invoerlengte van het model, en dan embed je alleen het
  begin van elk fragment.
- Moet de vraag en de fragmenten in dezelfde ruimte zetten, ongeacht taal. Een
  Nederlandse vraag over een Engelse docs-site (of andersom) werkt alleen met
  een meertalig model.
- Wordt honderden keren aangeroepen bij het indexeren en één keer per vraag.
  Snelheid telt dus vooral bij het indexeren; bij het zoeken merk je er niets
  van.

### `chatModel` — antwoorden

- Krijgt een **Engelse** systeemprompt en een user-bericht met genummerde
  fragmenten en de vraag. Moet antwoorden in de taal van de vraag (`Write in
  the same language as the question.` — bewust zonder voorbeeldtaal, zie
  `CLAUDE.md`). Kleine modellen glijden hier af naar Engels of naar het
  Engels van de fragmenten.
- Moet strikt bij de fragmenten blijven en **elke bewering citeren** met
  `[n]` (referentiemodus) of `<a class="ref" href="#bron-N">N</a>`
  (pagina-modus). Weglaten van citaties is de meest voorkomende fout van
  kleine modellen (zie de tabel in `OLLAMA.md`).
- In **pagina-modus** (de standaard) moet het bovendien een vaste vocabulaire
  van ~20 tags en ~25 CSS-klassen uit `skills/page-render.md` correct
  gebruiken, geen markdown en geen code fences produceren, en met
  `<article class="doc">` beginnen. Alles buiten die vocabulaire filtert
  `sanitize.js` weg, dus fout gaat het nooit — maar een model dat de klassen
  niet oppikt levert een vlakke pagina op met alleen kopjes en alinea's. Dit
  is de modus die het verschil maakt tussen een 8B- en een 24B-model.
- Draait met `temperature: 0.2` en zonder `num_predict`: het model bepaalt
  zelf wanneer het klaar is.

### Het contextvenster: `numCtx` = 8192

`selectContext()` in `src/answer.ts` rekent met ~4 tekens per token en
reserveert eerst systeemprompt + vraag + 2500 tekens voor het antwoord; de
rest is voor fragmenten. Met de huidige bestanden:

| | Pagina-modus | Referentiemodus |
| --- | --- | --- |
| Budget in tekens (8192 × 4) | 32.768 | 32.768 |
| Systeemprompt (gemeten) | 4.403 | 962 |
| Gereserveerd (prompt + vraag + 2500) | ≈ 7.000 | ≈ 3.500 |
| Over voor fragmenten | ≈ 25.800 | ≈ 29.200 |
| Kosten per fragment (1400 + ~150 metadata) | ≈ 1.550 | ≈ 1.550 |
| Fragmenten die passen | ≈ 16 | ≈ 18 |

Met `topK: 8` gebruik je dus ongeveer de helft van het budget: de prompt is
dan ~17.000 tekens in pagina-modus, grofweg 4.300 tokens volgens de
4-tekens-regel. Twee kanttekeningen:

- **De 4-tekens-regel is voor Engels.** Nederlands zit eerder op 3–3,5 tekens
  per token, en HTML-fragmenten (tabellen, code) nog lager. Reken voor een
  Nederlandse site op 5.000–6.000 tokens voor dezelfde prompt, plus 1.000–1.500
  voor een pagina van 450 woorden in HTML. Dat past nog in 8192, maar niet
  ruim. Verhoog je `topK` naar 12 of meer, verhoog dan ook `numCtx` naar
  16384 — anders knipt `selectContext` fragmenten weg zonder melding, of erger,
  kapt Ollama zelf af aan het begin van de prompt, waar de instructies staan.
- **Een redenerend model schrijft zijn gedachten óók in dit venster.** Zie
  §2 over denkmodus; dit is de belangrijkste reden om die uit te zetten.

Elk model in de tabel hieronder heeft een venster van minstens 16K, dus
`numCtx` is nooit de beperking van het model — het is de knop die je zelf
draait. Groter venster kost geheugen (de KV-cache groeit lineair mee); bij
8192 is dat een paar honderd MB tot ~1 GB, afhankelijk van het model.

## 2. Chatmodellen

### Reasoning-modellen: eerst dit lezen

`chatStream` in `src/ollama.ts` en `src/openai.ts` leest van elk streaming-chunk alleen
`message.content`. Sinds Ollama 0.9 zetten modellen met de capability
`thinking` hun redenering in een apart veld `message.thinking`, en dat is
**standaard aan**, ook via de API. Voor deze app betekent dat:

1. **De pagina blijft leeg zolang het model denkt.** De redenering komt niet
   in `content`, dus de browser ziet seconden tot minuten lang niets. Voor
   de bezoeker is dat niet te onderscheiden van een vastloper.
2. **De redenering telt mee in `numCtx`.** Er staat geen `num_predict` op het
   verzoek. Een model dat 3.000 tokens nadenkt over acht Nederlandse
   fragmenten kan het antwoord uit het venster duwen — en dan verlies je juist
   de fragmenten of de instructies aan het begin.
3. **Bij een model zónder de capability lekt de redenering wél.** Een eigen
   GGUF of een oudere Modelfile zonder thinking-template stuurt `<think>…`
   gewoon in `content`. `sanitize.js` haalt de onbekende tag weg, maar de
   tekst erin blijft staan, boven aan de pagina.

Controleren: `ollama show <model>` toont onder *Capabilities* of er
`thinking` staat. Op deze machine heeft `gemma4:26b-mlx` die capability;
`mistral-small:24b` en `qwen2.5:32b` niet.

Wat je kunt doen, in volgorde van netheid:

- **Kies een variant zonder denkmodus.** Qwen levert die expliciet:
  `qwen3:4b-instruct-2507-*` en `qwen3:30b-a3b-instruct-2507-*` zijn
  pure instructiemodellen. Dat is de schoonste oplossing en vraagt geen
  codewijziging.
- **Zet `think: false` in het verzoek.** Ollama's `/api/chat` accepteert een
  top-level veld `think` (boolean, of `low`/`medium`/`high` voor sommige
  modellen). Dit staat nu níet in `chatStream`; het is een regel in de body
  naast `stream: true`. Een Modelfile-parameter hiervoor bestaat niet
  (`PARAMETER think false` geeft een fout, GitHub-issue #14809), en een
  env-var evenmin — het moet per verzoek.
- **Qwen3's soft switch `/no_think`.** Qwen3-hybridmodellen schakelen om als
  `/no_think` in de systeemprompt of het user-bericht staat. Werkt zonder
  API-veld, maar is modelspecifiek en modelversie-gevoelig; Qwen3.5 heeft
  een andere template. Alleen als noodgreep.

Wil je een reasoning-model tóch met denkmodus draaien, dan moet `chatStream`
ook `message.thinking` gaan lezen en de server een "denkt na…"-status naar
de UI sturen — dat is werk, en het staat in `CLAUDE.md` als ongeverifieerd.

### Kandidaten

Geheugen = schijfgrootte van de standaardtag in de Ollama-bibliotheek
(september 2026); resident komt daar ~10–20% bij, plus de KV-cache. "NL" is
een oordeel op basis van de officieel ondersteunde talen en de ervaringen in
`OLLAMA.md`, niet op een benchmark — die zijn er voor Nederlands niet
betrouwbaar. Meet zelf, zie §5.

| Model (tag) | Geheugen | Context (model) | Denkmodus | Instructies volgen | Nederlands | Pagina-modus |
| --- | --- | --- | --- | --- | --- | --- |
| `qwen3:4b-instruct-2507-q4_K_M` | ~2,5 GB | 256K | Nee | Redelijk voor 4B | Ja (119 talen, Nederlands expliciet) | Vlak; alleen kopjes en alinea's |
| `qwen3:8b` | ~5,2 GB | 40K | **Ja, standaard aan** | Goed | Ja | Matig; citaties vallen soms weg |
| `qwen3:14b` | ~9,3 GB | 40K | **Ja, standaard aan** | Goed | Ja | Bruikbaar |
| `qwen3:30b-a3b-instruct-2507-q4_K_M` | ~19 GB | 256K | Nee | Goed | Ja | Goed; snel omdat maar 3B actief is |
| `qwen3:32b` | ~20 GB | 40K | **Ja, standaard aan** | Zeer goed | Ja | Goed, maar traag op 32 GB |
| `qwen3.5:9b` / `:27b` | ~6,6 / ~17 GB | 256K | **Ja, standaard aan** (hybride) | Goed | Ja (201 talen geclaimd) | Onbekend — nog niet gemeten |
| `qwen3.6:27b` | ~18 GB | 256K | Waarschijnlijk; controleer met `ollama show` | Onbekend | Onbekend | Onbekend |
| `qwen2.5:7b` / `:14b` | ~4,7 / ~9 GB | 32K | Nee | Goed | Redelijk; Nederlands niet in de officiële lijst van 29 | 7b vlak, 14b bruikbaar |
| `qwen2.5:32b` | ~19 GB | 32K | Nee | Zeer goed | Goed | Netste citaties, maar swapte op 32 GB (`OLLAMA.md`) |
| `mistral-small:24b` | ~14 GB | 32K | Nee | Zeer goed | Goed (Nederlands officieel) | Goed — de huidige standaard |
| `llama3.1:8b` | ~4,9 GB | 128K | Nee | Redelijk | Zwak; Nederlands niet officieel, wisselt naar Engels | Vlak; laat verwijzingen weg |
| `llama3.2:3b` | ~2,0 GB | 128K | Nee | Zwak voor deze prompt | Zwak | Niet geschikt |
| `gemma3:4b` / `:12b` / `:27b` | ~3,3 / ~8 / ~17 GB | 128K | Nee | 4b matig, 12b+ goed | Goed (140+ talen geclaimd) | 4b vlak; 12b bruikbaar; 27b goed |
| `gemma4:12b` / `:26b` / `:31b` | ~7,6 / ~19 / ~20 GB | 256K | **Ja** (capability `thinking`) | Onbekend voor deze prompt | Onbekend | Onbekend — nog niet gemeten |
| `phi4:14b` | ~9,1 GB | 16K | Nee | Goed | Zwak; Engelstalig getraind | Alleen voor Engelse sites |

Toelichting bij de qwen3-serie, omdat daar de vraag lag:

- **`qwen3` (april 2025)** is één hybride model per grootte: denkmodus aan
  tenzij je hem uitzet. De `-2507`-tags (juli 2025) splitsen dat in aparte
  `instruct`- en `thinking`-modellen, maar alleen voor 4B en 30B-A3B — voor
  8B, 14B en 32B bestaat geen instruct-only variant. Wil je `qwen3:8b`, dan
  moet `think: false` in de code of `/no_think` in de prompt.
- **`qwen3:30b-a3b`** is een mixture-of-experts: 30B parameters op schijf en
  in het geheugen, maar per token zijn er 3B actief. Het genereert dus zo
  snel als een 3–4B-model terwijl het qua kwaliteit dichter bij 14B–32B zit.
  Dat is precies de verhouding die deze app nodig heeft: 19 GB geheugen is
  veel, maar op een 32 GB-machine met `bge-m3` erbij past het net — meet het,
  want `qwen2.5:32b` met 19 GB ging hier swappen. De instruct-2507-variant
  heeft geen denkmodus en een 256K-venster.
- **`qwen3.5` en `qwen3.6`** (2026) zijn nieuwer en claimen meer talen, maar
  zijn in deze app niet getest. Denkmodus staat bij 3.5 standaard aan; voor
  3.6 is dat niet bevestigd. Behandel ze als kandidaten voor de meting in §5,
  niet als aanbeveling.
- **Tags met `-q8_0` of `-fp16`** zijn dubbele tot viervoudige grootte voor een
  kleine kwaliteitswinst. Voor deze taak (kort, gegrond, gestructureerd) is
  Q4_K_M ruim voldoende; neem liever een grotere Q4 dan een kleinere Q8.

## 3. Embedmodellen

| Model | Geheugen | Dimensies | Max. invoer | Meertalig | Opmerking |
| --- | --- | --- | --- | --- | --- |
| `bge-m3` | 1,2 GB | 1024 | 8192 tokens | Ja, 100+ talen | Huidige keuze. Fragmenten van 1400 tekens passen ruim. |
| `nomic-embed-text` (v1.5) | 274 MB | 768 | 2K tokens (Ollama-tag) | Nee, Engels | Snel; voor een Nederlandse site merkbaar slechter (`OLLAMA.md`). |
| `mxbai-embed-large` | 670 MB | 1024 | **512 tokens** | Nee, Engels | Te kort: een fragment van 1400 tekens plus kopjespad wordt afgekapt. Vermijden. |
| `snowflake-arctic-embed2` | 1,2 GB | 1024 | 8K tokens | Ja; getest op EN/FR/ES/IT/DE, Nederlands niet genoemd | Reëel alternatief voor `bge-m3`; geen reden om te wisselen zonder meting. |
| `qwen3-embedding:0.6b` / `:4b` | 0,6 / 2,5 GB | tot 4096 (instelbaar) | 32K / 40K tokens | Ja, 100+ talen | Sterk op meertalige benchmarks; 4096 dimensies maakt de brute-force cosine in `vectorSearch` vier keer zo duur als 1024. Bij <100k fragmenten geen probleem. |

Dimensies en maximale invoer staan niet allemaal op de Ollama-pagina's;
`ollama show <model>` geeft *embedding length* en *context length*. Voor
`bge-m3` op deze machine: 1024 en 8192.

### Wat er gebeurt als je van embedmodel wisselt

Dit wordt afgevangen, maar niet helemaal.

- De store bewaart de naam onder `meta.embedModel`; die wordt pas
  weggeschreven **aan het eind van een geslaagde run** (`src/indexer.ts`).
- Bij de volgende start vergelijkt `needsRefresh()` de naam met de config en
  start `Indexer.run()` een **volledige herindexering** zodra ze verschillen.
  De terminal meldt `embedding-model gewijzigd: A → B`.
- Breekt die run halverwege af, dan staat de oude naam nog in `meta`, dus de
  volgende start doet het opnieuw. Zelfherstellend.
- **Tijdens** de herindexering staan er vectoren van twee modellen in
  `chunks`. `loadVectors()` in `src/store.ts` kiest de meest voorkomende
  dimensie en negeert de rest — dus bij `bge-m3` (1024) → `nomic-embed-text`
  (768) zoek je eerst nog op de oude vectoren en klapt het om zodra de nieuwe
  in de meerderheid zijn. Vraagvectoren met een andere dimensie leveren nul
  vectortreffers; het zoeken valt dan stil terug op BM25.
- **Niet afgevangen:** twee modellen met **dezelfde dimensie**, bv. `bge-m3`
  → `mxbai-embed-large` of `snowflake-arctic-embed2` (alle 1024). Dan zijn
  de oude en nieuwe vectoren niet te onderscheiden en worden ze tijdens de
  herindexering door elkaar vergeleken. De scores zijn dan onzin, zonder
  melding, tot de run klaar is. Zet in dat geval de app even niet open voor
  bezoekers, of draai `npm run index -- --force` los vóór je de server start.
- Van **chatmodel** wisselen heeft geen gevolgen voor de index: één regel in
  de config, herstart, klaar.

## 4. Aanbevelingen per situatie

De regel uit `OLLAMA.md` blijft gelden: reken op ongeveer twee keer de
grootte van het chatmodel aan vrij geheugen, want het embedmodel, de KV-cache
en het OS moeten er ook bij.

### Laptop, ~16 GB

- **Embed:** `bge-m3` (1,2 GB). Wisselen naar `nomic-embed-text` scheelt
  ~1 GB, en dat is het niet waard als de site Nederlands is.
- **Chat, referentiemodus:** `qwen3:8b` met `think: false`, of
  `qwen2.5:7b` als je de code niet wilt aanraken. Beide ~5 GB.
- **Chat, pagina-modus:** `gemma3:12b` (~8 GB) of `qwen3:14b` (~9,3 GB,
  denkmodus uit). Krap; sluit andere zware programma's. Past het niet, zet
  dan de UI standaard op `?refs=true` — een 8B-model doet die modus prima.
- Niet doen: `llama3.2:3b` of `qwen3:4b` in pagina-modus. Je krijgt een
  pagina zonder structuur en met halve citaties.

### Werkstation, ~32–64 GB

- **Embed:** `bge-m3`.
- **Chat:** `mistral-small:24b` (14 GB) is de veilige keus en de huidige
  standaard: geen denkmodus, Nederlands officieel, goede opmaak, gemeten in
  `OLLAMA.md` (99 s per pagina, 29 s referentiemodus op deze machine).
- **Uitproberen:** `qwen3:30b-a3b-instruct-2507-q4_K_M` (19 GB). Sneller per
  token dan `mistral-small`, waarschijnlijk beter in citaties, geen
  denkmodus. Op 32 GB is het op het randje — deze machine (32 GB) swapte al
  met `qwen2.5:32b` op 19 GB. Op 48–64 GB zonder zorgen.
- Op 64 GB: `qwen3:32b` (met `think: false`) of `gemma3:27b` zijn ook
  haalbaar. Kwaliteitsverschil met de 30B-A3B is klein; snelheidsverschil
  groot.

### Zo goed mogelijk, geheugen geen bezwaar

- **Embed:** `bge-m3` blijft prima. Wil je het uiterste, meet
  `qwen3-embedding:4b` erbij; verwacht winst bij Nederlandse parafrases,
  geen winst bij exacte termen (dat doet BM25 al).
- **Chat:** `qwen3:32b` of `qwen2.5:32b` in Q4 (20 GB) — of, als het echt
  niet uitmaakt, `qwen3:32b-q8_0` (35 GB). Denkmodus uit; dit is geen
  redeneertaak maar een gronding-en-opmaaktaak, en denken kost alleen tijd
  en context. `qwen3.5:27b` en `gemma4:31b` zijn de kandidaten om tegen die
  basislijn te meten; of ze in pagina-modus beter zijn is niet bekend.
- Verhoog dan ook `numCtx` naar 16384 en `topK` naar 12: een groot model kan
  meer fragmenten aan zonder te verdwalen, en meer fragmenten betekent
  minder "dat vind ik hier niet".

Op deze machine (32 GB, Ollama 0.33.2) staan al klaar: `bge-m3`,
`nomic-embed-text`, `mistral-small:24b`, `qwen2.5:32b`, `gemma4:26b-mlx`,
`gemma3` (4b), `llama3.1:8b`, `llama3.2` (3b). Geen qwen3; die moet je eerst
ophalen.

## 5. Zelf meten welk model beter is voor jouw site

Een benchmark van internet zegt niets over jouw site, jouw taal en deze
prompt. Dit kost een half uur per model.

**1. Maak een vaste vragenset.** Acht tot tien vragen, in een tekstbestand,
in de taal van je bezoekers. Neem bewust mee:

- twee vragen waarvan het antwoord op één pagina staat;
- twee die fragmenten van meerdere pagina's vragen;
- twee met een exacte term (foutcode, productnaam, commando);
- twee waarvan het antwoord **niet** op de site staat — het model moet dat
  zeggen, niet verzinnen;
- één in de andere taal (Engels bij een Nederlandse site of andersom).

**2. Controleer eerst de retrieval, los van het model.** Voor elke vraag:

```bash
curl -s 'http://127.0.0.1:4173/api/search?q=hoe+installeer+ik+het' > /tmp/claude/search.json
```

Staat de juiste pagina in de top 8? Zo niet, dan ligt het probleem bij
`embedModel`, `topK` of de chunking, en wisselt het chatmodel er niets aan.
Kijk naar `from.keyword` en `from.vector`: een treffer die alleen via BM25
binnenkomt is een teken dat het embedmodel de parafrase mist.

**3. Draai de vragen per chatmodel.** Pas in `sitemind.config.json` alleen
`chat.model` aan en herstart; de index blijft staan. Draai elke vraag
in beide modi (`?q=…` en `?q=…&refs=true`) en houd per antwoord bij:

- **Gegrond?** Staat elke bewering in een fragment? Tel verzinsels.
- **Geciteerd?** Heeft elke alinea (refs) of elke sectie (pagina) een
  verwijzing, en wijst die naar het juiste fragment?
- **Taal?** Antwoord in de taal van de vraag, ook bij Engelse bronnen?
- **"Niet gevonden"?** Zegt het model dat eerlijk bij de twee vragen zonder
  antwoord?
- **Opmaak (alleen pagina-modus)?** Gebruikt het `steps`, `kv`, `callout`,
  `card` waar dat past, of alleen `<h2>` en `<p>`? Bekijk de bron van de
  gerenderde pagina; wat `sanitize.js` heeft weggehaald is verschil tussen
  ruwe stream en DOM.
- **Tijd tot eerste token en totale tijd.** Uit het `done`-event van
  `/api/ask`, of gewoon een stopwatch. Bij een reasoning-model: hoe lang
  blijft de pagina leeg?

Een simpel scoreblad met 0/1 per criterium per vraag is genoeg; je zoekt geen
decimalen maar een winnaar.

**4. Kijk naar het geheugen tijdens de run.**

```bash
ps -Ao rss,comm > /tmp/claude/rss.txt
```

Zoek `llama-server` (of `ollama`) in dat bestand. Zit het totaal binnen een
paar GB van je fysieke geheugen, dan swapt de machine en zegt de gemeten
tijd niets meer — dan is het model te groot, ongeacht de kwaliteit.

**5. Pas daarna aan de knoppen draaien.** Wint een model maar mist het
bronnen, verhoog `topK` en `numCtx` samen. Verzint het, verlaag
`temperature` naar 0.1. Valt het terug naar Engels, dat is een modelkeuze,
niet een instelling; de prompt bevat bewust geen voorbeeldtaal.

Wissel je tussendoor van **embedmodel**, doe dat als aparte stap: de app
herindexeert dan volledig (§3), en je meet pas iets zinnigs als dat klaar is.
