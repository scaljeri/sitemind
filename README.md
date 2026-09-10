# SiteMind

> **Give your static site a mind.**

Een statische site weet alles en kan niets zeggen. SiteMind leest hem uit en
geeft hem een stem: je zet één of meer URL's in een config, de app crawlt en
indexeert die bij het opstarten, en serveert daarna een Google-achtige
zoekpagina. De zoekbalk staat in het midden; na een vraag schuift hij naar boven
en verschijnt eronder het resultaat — gegenereerd door een lokaal Ollama-model
uit de werkelijke inhoud van de site.

Zoeken gaat op betekenis, niet op trefwoord: staat het woord dat je typte
nergens op de pagina die je zoekt, dan vindt SiteMind hem alsnog.

Alles draait lokaal: geen externe API's, geen data die je machine verlaat.

## Twee weergaven

| URL | Wat je krijgt |
| --- | --- |
| `?q=…` | **Pagina-modus (standaard).** Het model schrijft een complete pagina: titel, lede, secties, stappen, kaarten, uitlichtingen. Alsof de site deze pagina altijd al had. |
| `?q=…&refs=true` | **Referentiemodus.** Eén antwoord in Markdown met `[n]`-verwijzingen en de bronnenlijst eronder — compacter, en makkelijker te controleren. |

`?self=true` is de expliciete vorm van de standaard; beide weergaven zijn met
één klik uit elkaar te bereiken.

In pagina-modus bouwt het model de opmaak zelf, met een vaste woordenschat aan
CSS-klassen die in [`public/page.css`](public/page.css) staat en aan het model
wordt uitgelegd in [`skills/page-render.md`](skills/page-render.md). Wil je dat
gegenereerde pagina's er anders uitzien, dan pas je die twee bestanden aan —
geen code, geen herstart: de skill wordt per vraag opnieuw van schijf gelezen.

De HTML die het model produceert gaat **nooit rechtstreeks de pagina in**. Het is
tekst van een taalmodel over inhoud van een vreemde website, en die combinatie
verdient geen vertrouwen: [`public/sanitize.js`](public/sanitize.js) laat alleen
de toegestane tags, attributen en klassenamen door. Een verzonnen klasse doet
daardoor zichtbaar niets, in plaats van onopgemerkt door te sijpelen.

## Snel starten

```bash
npm install
ollama serve                 # in een apart venster — zie OLLAMA.md
npm start                    # http://127.0.0.1:4173
```

Bij het opstarten wacht de app tot Ollama antwoordt, controleert of beide
modellen aanwezig zijn en laadt ze alvast in. Pas daarna begint het crawlen —
op de achtergrond, met live voortgang in de UI. Is Ollama niet bereikbaar, dan
blijft de site gewoon draaien en toont hij een melding met de reden; zodra
Ollama opkomt, gaat het indexeren alsnog van start.

Alles over het starten en instellen van Ollama staat in **[OLLAMA.md](OLLAMA.md)**.

Tests draaien:

```bash
npm test        # regressietests; de indexertest vereist een draaiende Ollama
npm run typecheck
```

Losse indexering zonder de server:

```bash
npm run index            # incrementeel: alleen verouderde pagina's
npm run index -- --force # alles opnieuw ophalen en embedden
```

## Vereiste modellen

```bash
ollama pull bge-m3        # embeddings (meertalig, 1024 dimensies)
ollama pull mistral-small:24b   # antwoordgeneratie
```

Zwaarder als je het geheugen hebt: `qwen2.5:32b`. Lichter: `gemma3` of
`llama3.1:8b` — die maken in pagina-modus wel vlakkere pagina's. Voor
`embedModel` kan `nomic-embed-text` (sneller, Engelstalig). Wissel je van
embedding-model, dan herindexeert de app automatisch volledig — vectoren van
verschillende modellen zijn niet vergelijkbaar. Zie **[OLLAMA.md](OLLAMA.md)**
voor het geheugenbudget: de app houdt beide modellen tegelijk warm.

## Configuratie — `sitemind.config.json`

```jsonc
{
  "title": "SiteMind",                  // titel in header en browsertab
  "subtitle": "…",                     // regel onder de titel op de homepage

  "sites": [
    {
      "url": "https://docs.astro.build/en/getting-started/",
      "title": "Astro Docs",           // label in de site-keuze; leeg = titel van de startpagina
      "maxPages": 60,                  // harde bovengrens per site
      "include": ["^/en/"],            // regexes op het pad; leeg = alles binnen scope
      "exclude": ["\\.(png|pdf)$"],    // regexes die pagina's uitsluiten
      "scope": "/en/docs/"             // optioneel; zie hieronder
    },
    { "path": "./import/wiki", "title": "Interne wiki" }   // of een map: altijd alle bestanden
  ],

  // Twee endpoints, want het zijn twee soorten werk. Ze mogen op verschillende
  // machines met verschillende protocollen draaien; zie "Twee modellen".
  "chat": {                            // schrijft de antwoorden
    "host": "http://127.0.0.1:11434",  // mag een remote vLLM zijn
    "model": "mistral-small:24b",      // leeg = bij het opstarten ontdekken
    "protocol": "auto",                // auto | ollama | openai
    "temperature": 0.2,
    "numCtx": 8192,                    // bepaalt hoeveel fragmenten in de prompt passen
    "startupTimeoutMs": 30000,         // hoe lang bij het starten op de server gewacht wordt
    "keepAlive": "10m",                // alleen Ollama; duur mét eenheid, -1 (getal) = onbeperkt
    "maxTokens": 1500,                 // bovengrens per antwoord; zonder grens praat een model door
    "warmup": true,                    // model vooraf laden i.p.v. bij de eerste vraag
    "foldSystemPrompt": false          // aan voor templates zonder system-role (Gemma)
  },

  "embed": {                           // maakt de vectoren; `null` = geen vectorzoeken
    "host": "http://127.0.0.1:11434",
    "model": "bge-m3",                 // leeg = ontdekken; wisselen = volledige herindexering
    "protocol": "auto",
    "keepAlive": "10m"
  },

  "crawl": {
    "concurrency": 4,
    "requestDelayMs": 150,             // beleefdheidspauze per worker
    "timeoutMs": 20000,
    "userAgent": "sitemind-indexer/0.1 (+local)",
    "useSitemap": false,               // aan: sitemap.xml erbij, voor ongelinkte pagina's
    "insecureTls": false,              // aan: certificaatcontrole uit (self-signed / interne CA)
    "refreshOnStart": true,
    "maxAgeHours": 24                  // jonger dan dit = niet opnieuw embedden
  },

  "chunk": {
    "targetChars": 1400,               // streefgrootte per fragment
    "overlapChars": 200,               // overlap zodat antwoorden niet halveren
    "minChars": 120                    // kleinere fragmenten worden samengevoegd
  },

  "search": {
    "candidates": 60,                  // kandidaten per zoekmethode vóór fusie
    "topK": 8,                         // fragmenten die het model te zien krijgt
    "minScore": 0                      // let op: RRF-schaal, max ≈ 0,033 (zonder FTS5: 0,016)
  },

  "server": { "port": 4173, "host": "127.0.0.1" },
  "answerLanguage": "auto",            // "auto" = taal van de vraag volgen
  "dbPath": "data/index.db"
}
```

Een andere config gebruiken: `SITEMIND_CONFIG=./intranet.json npm start`.

## De index meenemen naar nieuwe code

`data/index.db` is een SQLite-database in **WAL-modus**, en dat betekent dat er
naast `index.db` ook een `index.db-wal` en `index.db-shm` staan. Kopieer je
alleen `index.db` terwijl de app draait, dan mis je alles wat nog in de WAL zat.
Gemeten: van 300 pagina's overleefden er **220**.

Twee manieren die wél werken:

```bash
# 1. App stoppen, dan kopiëren. SQLite ruimt de WAL bij het afsluiten op,
#    dus index.db is daarna compleet en op zichzelf genoeg.
systemctl stop sitemind      # of: Ctrl+C
cp -a data/ data-backup/

# 2. Zonder stoppen: alle drie de bestanden, in deze volgorde.
cp data/index.db data/index.db-wal data/index.db-shm backup/
```

Terugzetten is de omgekeerde weg — en let er dan op dat de bestanden
leesbaar zijn voor de gebruiker die de app draait (in de container is dat
`sitemind`, uid 10001, niet root).

**Wat je index alsnog weggooit.** Drie dingen, en ze zeggen het alle drie in de
terminal:

| in de terminal | wat er gebeurde |
| --- | --- |
| `Embedding-model gewijzigd (x → y); volledige herindexering` | een andere `embed.model` — vectoren van twee modellen zijn onvergelijkbaar |
| `Herkomst van de bestaande vectoren is onbekend` | een vorige run is afgebroken vóór hij zijn model kon vastleggen |
| `N pagina's opgeruimd van 1 site(s) die niet meer in de config staan` | een `url` of `path` in `sites[]` is veranderd |

Die laatste is de verraderlijkste: bij een map is de sleutel het pad **zoals het
in de config staat**. Verander je `./import/wiki` in `/srv/wiki` — hetzelfde
mapje, andere notatie — dan is dat voor de app een andere bron en verdwijnt de
oude. Laat `sites[].path` dus letterlijk staan zoals hij is.

Staat `embed.model` op `""` (ontdekken), let dan extra op: ontdekt de app op de
nieuwe machine een ander model dan op de oude, dan volgt er een volledige
herindexering. Zet hem expliciet als je dat wilt uitsluiten.

## Taal

Rechtsboven staat een vlaggetje. Klap het open en je krijgt vlag plus taalnaam;
gekozen blijft alleen de vlag staan. Vijf talen: Nederlands, Engels, Duits, Frans
en Spaans.

De keuze doet twee dingen tegelijk. De interface wisselt van taal — knoppen,
placeholders, statusregels, ook de `aria-label`s — en **het model schrijft zijn
antwoord in dezelfde taal**, ook als je je vraag in het Nederlands typt. Je kijkt
naar een Franse pagina; een Nederlands antwoord eronder zou onzin zijn.

De keuze wordt onthouden (`localStorage`) en gaat mee in de URL als `?lang=fr`,
zodat een gedeelde link hetzelfde antwoord oplevert. Bij een eerste bezoek kijkt
de app naar de taal van je browser en valt terug op Nederlands.

De teksten staan in [`public/i18n.js`](public/i18n.js). Wil je er een taal bij,
voeg hem daar toe én in `PROMPTTAAL` in [`src/answer.ts`](src/answer.ts) — een
regressietest weigert elke sleutel die in een taal ontbreekt.

Wat níét meewisselt: crawldiagnoses, configfouten en de terminalregels. Die zijn
voor wie de app draait, niet voor wie hem bezoekt, en blijven Nederlands.

## Meerdere bronnen, en kiezen tussen ze

Staan er meerdere sites in de config, dan verschijnt er een keuze in de balk.
Bij één bron blijft hij weg — een keuze uit één is geen keuze.

| selectie | wat er op de knop staat |
| --- | --- |
| alles | *Alle sites* |
| precies één | de titel van die site |
| twee of meer | *3 sites geselecteerd* |

De keuze staat in de URL (`?sites=…`), dus een gedeelde link neemt hem mee.
"Alles" komt er bewust *niet* in: zo telt een site die je later toevoegt vanzelf
mee in plaats van dat een oude link de lijst van toen bevriest. Wijzig je de
selectie terwijl er een antwoord in beeld staat, dan wordt de vraag opnieuw
gesteld — een filter dat pas bij de volgende vraag werkt, is geen filter.

Het label komt uit `sites[].title`, en dat wordt **bij elke start opnieuw
toegepast** — pas je de titel aan, dan zie je dat na een herstart, zonder
herindexering. Laat je `title` weg, dan valt het label terug op wat de crawl
zag: de titel van de startpagina, en bij een map de naam van de map. Die
gecrawlde titel wordt tijdens het indexeren vastgelegd en blijft onder je
config-titel bewaard, dus `title` weer weghalen brengt hem gewoon terug.

## Een map als bron

Niet alles is te crawlen. Inhoud achter een login, uit een export of uit een
ander systeem zet je van tevoren klaar als een map met JSON — één bestand per
pagina — en dan wijs je met `path` in plaats van `url`:

```jsonc
"sites": [{ "path": "./import/wiki" }]
```

Elk `*.json` in die map (ook in submappen) is één pagina:

```json
{
  "url": "https://wiki.intern/spaces/DOCS/pages/12345/Aan+de+slag",
  "title": "Aan de slag",
  "html": "<p>…</p>"
}
```

| veld | | |
| --- | --- | --- |
| `url` | verplicht, **absoluut** | wordt de identiteit van de pagina én de link in de bronnenlijst |
| `html` | verplicht | gaat kaal de extractie in; een wrapper is niet nodig |
| `title` | optioneel | het bronlabel; zonder dit wint de eerste `<h1>` uit de inhoud |

`url` moet absoluut zijn omdat hij één-op-één in de bronnenlijst terechtkomt —
een relatief pad zou de lezer naar SiteMind zelf sturen in plaats van naar de
bron. Kop-`id`'s in de HTML blijven werken als `#anchor`, zodat een verwijzing
naar de juiste passage springt.

`include` en `exclude` gelden net als bij een gecrawlde site; ze draaien op het
pad van de `url`. Eén kapot bestand wordt één overgeslagen pagina met de reden
erbij, niet een afgebroken run.

**`maxPages` bestaat hier niet.** Een map wordt altijd volledig gelezen. Die
grens is er alleen voor een crawl, omdat je bij een URL niet weet wat er gaat
gebeuren: een site kan eindeloos nieuwe adressen verzinnen. Een map is eindig,
`readdir` geeft een vaste lijst, en een instelbare rem zou daar alleen maar
stilzwijgend een deel van je export kunnen wegsnijden. Zet je hem tóch in de
config, dan wordt hij geweigerd met de lijst van wat er wél mag.

De app kent geen enkel bronsysteem: wat die map vult — een wiki-export, een
ander CMS — is de zaak van het script dat hem schrijft.


Losse knoppen zonder de config aan te raken — handig in een container:
`SITEMIND_CHAT_HOST`, `SITEMIND_CHAT_MODEL`, `SITEMIND_EMBED_HOST`,
`SITEMIND_EMBED_MODEL`, `SITEMIND_HOST` en `SITEMIND_PORT`.

## Twee modellen, twee servers

SiteMind gebruikt twee modellen omdat het twee onverenigbare taken zijn:

| | wat het doet | wanneer |
| --- | --- | --- |
| **embed** | zet tekst om in een vector van getallen, zodat betekenis vergelijkbaar wordt | bij het indexeren (elk fragment) **en bij elke vraag** |
| **chat** | schrijft het antwoord uit de gevonden fragmenten | bij elke vraag |

Een generatief model kan het eerste niet: het is getraind om het volgende token
te voorspellen, niet om te meten hoe dicht twee teksten bij elkaar liggen. En
een OpenAI-compatibele server die voor generatie gestart is, serveert
`/v1/embeddings` niet eens.

**Ze mogen apart staan.** `chat` op een remote vLLM en `embed` lokaal is de
combinatie waar dit voor gebouwd is:

```jsonc
"chat":  { "host": "http://gpu-machine:8000", "model": "" },
"embed": { "host": "http://127.0.0.1:11434", "model": "bge-m3" }
```

`protocol` en `model` mogen leeg blijven. Bij het opstarten toetst SiteMind
eerst `/api/version` (Ollama) en dan `/v1/models` (OpenAI-compatibel), en kiest
bij een leeg `model` het eerste dat de server aanbiedt — met de gemaakte keuze
én de volledige lijst in de terminal. Die volgorde is geen detail: Ollama
serveert óók een `/v1`-laag, en wie daar "openai" raadt verliest `keep_alive` en
de capabilities waarmee `think: false` bepaald wordt, zonder dat er iets
stukgaat.

**Gemma en de system-role.** Chat-templates uit de Gemma-familie kennen geen
aparte system-role en weigeren het verzoek met HTTP 400 vanuit de template.
SiteMind vangt dat op: na één zo'n 400 gaat de systeemtekst voortaan in de
eerste user-beurt mee, met een regel in de terminal. Wil je die ene mislukte
poging overslaan, zet dan `"foldSystemPrompt": true`.

**`"embed": null` kan, maar kost je het semantische zoeken.** Dan worden er geen
vectoren meer gemaakt en blijft alleen de trefwoordhelft (FTS5/BM25) over.
Indexeren is dan onmogelijk — de index moet al bestaan — en een pagina waarvan
de woorden niet in de vraag voorkomen wordt niet meer gevonden. De app zegt dat
bij het opstarten en zet het in de UI.

## In een container

Het idee van de [Dockerfile](Dockerfile): bge-m3 doet zijn werk tijdens de
*build*, en de kant-en-klare index gaat mee het image in.

```bash
docker build --add-host=host.docker.internal:host-gateway -t sitemind .
docker run -p 4173:4173 \
  -e SITEMIND_CHAT_HOST=http://gpu-machine:8000 \
  -e SITEMIND_EMBED_HOST=http://host.docker.internal:11434 \
  sitemind
```

De buildstap verbindt alléén met het embed-endpoint — indexeren chat niet — dus
het chatmodel hoeft tijdens de build nog niet te bestaan.

Let op het `SITEMIND_EMBED_HOST` bij `docker run`: **ook met een ingebakken index
moet elke vraag geëmbed worden**, anders belandt hij niet in dezelfde
vectorruimte als de fragmenten. Wil je écht met één model draaien, zet dan
`"embed": null` in de config en accepteer trefwoordzoeken.

**Wat het indexeren in de terminal laat zien.** Zowel `npm start` als
`npm run index` schrijft per pagina één regel: volgnummer, aantal fragmenten,
verwerkingstijd, de resterende wachtrij en de URL. Overgeslagen pagina's krijgen
hun reden erbij (`∅` definitief, `⚠` tijdelijk, `↻` al actueel), duurt een fetch
langer dan vijf seconden dan meldt een `⋯`-regel waaróp gewacht wordt, en aan
het eind staat een samenvatting met de redenen gegroepeerd.

```
  ▸ [1/1] https://docs.astro.build/en/getting-started (max 60 pagina's)
    ✔  7/60    9 frag    1,2s  wachtrij  41  /en/guides/routing/
    ⚠ HTTP 503                    /en/guides/deploy/
    ⋯ nog bezig met /en/reference/api/ (6,0s)
  ▸ Klaar in 1m 12s (gem. 0,9s embedden per pagina): 58 pagina's, 512 fragmenten, 2 overgeslagen
```

Bij een map staat het totaal meteen boven de lijst, want dat is daar vooraf
bekend — bij een crawl blijkt pas onderweg hoeveel pagina's er zijn:

```
  ▸ [1/1] file:///export/wiki
      263 items te verwerken
    ✔   1/263    2 frag    0,1s  wachtrij 262  https://wiki.intern/spaces/DOCS/pages/1/…
```

Minder of meer regels: `SITEMIND_LOG=quiet` laat alleen begin en einde staan,
`SITEMIND_LOG=verbose` logt ook elke fetch op het moment dat hij vertrekt én elke
link die is genegeerd omdat hij buiten de scope viel.

**Pagina's die je mist.** Een link op de eigen site die niet in de wachtrij komt
— buiten de padscope, of door `include`/`exclude` geweigerd — was nergens te
zien zolang de crawl verder gewoon pagina's opleverde. Sinds kort sluit elke
site daarom af met een `ⓘ`-regel zodra dat gebeurt:

```
  ▸ Site klaar in 12,4s: 24 pagina's · 210 fragmenten · 0 overgeslagen · 0 verouderd opgeruimd
      ⓘ 4 URL's op deze site zijn niet geïndexeerd (scope https://site/docs/):
        buiten-scope  /plugins/plugins
        buiten-scope  /plugins/append
        buiten-scope  /api/v1
        uitgesloten   /docs/handleiding.pdf
        buiten-scope → verruim "sites[].scope" (bv. ""); uitgesloten → pas "include"/"exclude" van die site aan.
```

De lijst is compleet, niet een greep: welke pagina ontbreekt is nooit uit een
aantal af te leiden. De reden staat ervoor, want de twee vragen om een andere
ingreep — `buiten-scope` is de padscope, `uitgesloten` is `include`/`exclude`.

Dit is de veelvoorkomende val: staat je start-URL op `https://site/docs/index.html`,
dan is de scope `/docs/`, en een menu-item als `<a href="/./plugins/plugins">`
resolvet naar `https://site/plugins/plugins` — dus naar de *root*, buiten die
scope. De `/./` is daarbij onschuldig (de URL-parser kort dat in); dat het pad
absoluut is, is het punt. Zet in dat geval `"scope": ""` op die site.

**Als er iets misgaat.** Statuscodes komen niet kaal binnen — bij een 401 staat
het authenticatieschema erbij, bij een 3xx de `location`, bij een netwerkfout de
echte oorzaak uit Node (`fetch failed: ENOTFOUND — getaddrinfo …`) in plaats van
alleen "fetch failed". Levert een site nul pagina's op, dan volgt een `ⓘ`-regel
die zegt wélke oorzaak het is en wat de vervolgstap is. En een run met fouten
sluit af met een blok dat je in zijn geheel kunt doorsturen:

```
  ▸ Foutrapport — plak dit blok als je hulp vraagt
      Node v26.0.0 · darwin
      Geen proxy- of TLS-variabelen gezet
      Site: https://intranet.example/docs  ·  scope: https://intranet.example/docs/
        2×  HTTP 401 (www-authenticate: Negotiate, Basic realm="intranet"; server: nginx/1.24)
           eerst op: https://intranet.example/docs/afgeschermd
```

Overslagen die geen fout zijn — een PDF, een pagina die al actueel was — blijven
uit dat rapport; die staan op de `Overgeslagen:`-regel erboven.

**Scope.** Zonder `scope` crawlt de app binnen de map rond de start-URL: bij
`https://site.nl/docs/intro` is dat `/docs/`. Een trailing slash in de URL maakt
niets uit — te veel generatoren zetten er één achter elke pagina, dus dat is
geen betrouwbaar signaal. Wil je iets anders, zet `scope` expliciet: `"/docs/"`
beperkt, `""` opent de hele origin. Redirect de start-URL naar een andere host
(bijvoorbeeld `example.com` → `www.example.com`), dan verhuist de scope mee.

**`minScore` staat op de RRF-schaal**, niet op die van cosine-similariteit: de
hoogst haalbare gefuseerde score is ongeveer 0,033 (1/61 + 1/61). Een drempel
van 0,3 levert dus altijd nul resultaten op. En draait je Node zónder FTS5, dan
is er maar één zoekmethode en ligt het maximum op 0,016 — alles daarboven geeft
dan altijd nul treffers, zonder dat iets uitlegt waarom. Laat hem op 0 tenzij je
de scores uit `/api/search?q=…` erbij pakt.

## Hoe het werkt

```
config → crawl → extract → chunk → embed → SQLite
                                              ↓
vraag → embed → BM25 + cosine → RRF-fusie → topK fragmenten → LLM → antwoord + bronnen
```

1. **Crawl** (`src/crawler.ts`) — een BFS-link-crawl vanaf de start-URL, binnen
   dezelfde site en padscope (`www.` telt als dezelfde site). Dat is het hele
   mechanisme: links volgen, verder niets nodig. De crawl begint meteen bij de
   start-URL; `robots.txt` wordt niet gelezen en Allow/Disallow houden niets
   tegen. Alleen met `"useSitemap": true` wordt robots.txt alsnog opgehaald,
   voor de `Sitemap:`-regels erin — die worden dan gevolgd (ook gzipped), plus
   `sitemap.xml`. Dat kost tot vijftig fetches vóór de eerste pagina en levert
   alleen iets op voor pagina's waar niets naartoe linkt; standaard staat het
   uit. Links komen uit
   `<a>` en `<area>`, met `<base href>` en HTML-entities meegenomen. URL's
   worden genormaliseerd (fragment weg, tracking-parameters weg) en na een
   redirect geïndexeerd onder hun eindbestemming, zodat dezelfde pagina niet
   dubbel in de index komt — terwijl relatieve links wél tegen de originele
   URL mét slash worden geresolveerd, anders verdwijnen hele submappen.
   Rondlopen kan niet: elke genormaliseerde URL gaat in een `seen`-set, dus een
   cyclus (a → b → a), een zelflink en een `#kop`-variant leveren samen één
   ophaalactie op, en een redirect die op een al bezochte pagina uitkomt wordt
   overgeslagen. Een site die eindeloos nieuwe URL's verzint (agenda's,
   filters) valt daar buiten — daar is `maxPages` de grens.
   Draait de site op een self-signed certificaat of een interne CA, dan
   struikelt de crawl daar zonder meer op; `"insecureTls": true` (of eenmalig
   `SITEMIND_INSECURE_TLS=1 npm start`) zet de certificaatcontrole uit. De
   verbinding blijft versleuteld, maar er wordt niet meer gecontroleerd met wie
   je praat — de schonere route is `NODE_EXTRA_CA_CERTS=/pad/naar/ca.pem`.
   De vlag geldt procesbreed, en de crawl meldt hem één keer per run.
2. **Extract** (`src/extract.ts`) — cheerio gooit navigatie, footers en scripts
   weg, kiest `<main>`/`<article>` als die er is, en houdt per tekstblok bij
   onder welk kopjespad het staat. Tabellen worden Markdown, `<pre>` wordt een
   codeblok.
3. **Chunk** (`src/chunk.ts`) — blokken worden gegroepeerd tot fragmenten van
   ~1400 tekens met overlap. Een nieuw kopje start altijd een nieuw fragment, en
   het kopjespad gaat mee de embedding in: dat scheelt veel misgrepen.
4. **Index** (`src/store.ts`) — `node:sqlite` (ingebouwd sinds Node 24), met een
   FTS5-tabel voor BM25 en de embeddings als `Float32Array`-blobs. Geen native
   dependencies, geen aparte vector-database. Heeft je Node geen FTS5, dan valt
   deze stap weg en zoekt de app vector-only (zie hieronder).
5. **Zoeken** (`src/search.ts`) — hybride: BM25 vangt exacte termen (foutcodes,
   API-namen), cosine-similarity vangt parafrases. De twee ranglijsten worden
   samengevoegd met Reciprocal Rank Fusion, zodat scores op verschillende
   schalen niet met elkaar hoeven te concurreren.
6. **Antwoord** (`src/answer.ts`) — de topfragmenten gaan genummerd de prompt in
   en het model moet elke bewering onderbouwen met een verwijzing naar een
   nummer. In pagina-modus krijgt het daarbij de opmaaktaal uit
   `skills/page-render.md` mee en levert het HTML; in referentiemodus levert het
   Markdown. Beide streamen token voor token via SSE, en de browser rendert
   progressief mee — half binnengekomen markup is geen probleem, want de
   HTML-parser sluit open tags zelf.

## Endpoints

| Endpoint | Wat het doet |
| --- | --- |
| `GET /api/config` | Titel, ondertitel, sites en modelnamen voor de UI |
| `GET /api/status` | Indexstatistieken plus de huidige indexeervoortgang |
| `GET /api/progress` | SSE-stream met live indexeervoortgang |
| `GET /api/search?q=` | Alleen retrieval — handig om de zoekkwaliteit te debuggen |
| `GET /api/ask?q=` | SSE: eerst `mode` en `sources`, dan `token`-events, dan `done`. `&refs=true` schakelt naar referentiemodus |
| `POST /api/reindex?force=` | Start een indexering (shift+klik in de UI = `force`) |
| `POST /api/ollama/reconnect` | Opnieuw koppelen met Ollama, bv. na een late `ollama serve` |

## Bestanden

```
sitemind.config.json   de enige knop waar je normaal aan draait
OLLAMA.md             Ollama starten, modellen kiezen, problemen oplossen
skills/page-render.md wat het model over de opmaaktaal weet
src/config.ts         config laden en valideren
src/crawler.ts        BFS-crawl, sitemap, URL-normalisatie
src/folder.ts         map met pagina-JSON als bron
src/extract.ts        HTML → tekstblokken met kopjescontext
src/chunk.ts          blokken → fragmenten met overlap
src/provider.ts       kiest de server, ontdekt protocol en model
src/model.ts          gedeeld HTTP-werk, timeouts, ModelError
src/ollama.ts         protocol: /api/chat (NDJSON), /api/embed
src/openai.ts         protocol: /v1/chat/completions (SSE), /v1/embeddings
Dockerfile            index in de build, één model erna
src/store.ts          SQLite: FTS5, vectoren, statistieken
src/indexer.ts        pipeline + voortgangsstatus + gebeurtenisstroom
src/log.ts            gebeurtenissen → terminalregels (SITEMIND_LOG)
src/search.ts         hybride zoeken met RRF
src/answer.ts         prompt per modus bouwen, skill laden, context begrenzen
src/server.ts         Fastify + SSE + statische bestanden
src/cli-index.ts      `npm run index`
public/app.js         UI-logica, modus uit de URL, SSE
public/page.css       opmaaktaal voor gegenereerde pagina's
public/sanitize.js    allowlist voor de HTML van het model
public/markdown.js    renderer voor referentiemodus
public/sources.js     bronnen groeperen per pagina
public/i18n.js        UI-teksten in vijf talen
public/style.css      de schil: zoekbalk, bronnenlijst, statusbalken
tests/run.mts         regressietests voor bugs die er echt in hebben gezeten
data/index.db         de index (wordt aangemaakt, staat in .gitignore)
```

## Node-versie en FTS5

De app vraagt **Node 24 of nieuwer** (`engines` in `package.json`). Dat is geen
willekeurige ondergrens; er zitten twee harde stappen onder:

- `node:sqlite` bestaat sinds 22.5, maar zat tot 22.13 achter
  `--experimental-sqlite`. Daarvóór start de app niet eens: `import` van
  `node:sqlite` geeft dan `ERR_UNKNOWN_BUILTIN_MODULE`.
- De `timeout`-optie van `DatabaseSync` — de busy-timeout waarmee de CLI en de
  server tegelijk op dezelfde index mogen werken — kwam pas in 24.0 (en 22.16),
  en wordt daarvóór stílzwijgend genegeerd. `src/store.ts` zet daarom óók
  `PRAGMA busy_timeout`, die op elke build werkt.

De trefwoordhelft van het zoeken leunt op de **FTS5-extensie**, en die zit niet
in elke Node-build — ontbreekt hij, dan krijg je `no such module: fts5`.

Controleer je Node met:

```bash
node -e "new (require('node:sqlite').DatabaseSync)(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)')"
```

Geen uitvoer betekent dat het goed zit. Ontbreekt FTS5, dan **start de app
gewoon** en schakelt hij over op vector-only zoeken: parafrases werken
onverminderd, maar exacte termen — foutcodes, API-namen, productnamen — wegen
minder zwaar mee omdat BM25 wegvalt. Je ziet dat terug in de opstartmelding en
in `GET /api/status` onder `index.keywordSearch`. Een nieuwere Node herstelt de
volledige hybride zoekfunctie; daarna is één `npm run index -- --force` genoeg
om de trefwoordindex op te bouwen.

## Aandachtspunten

- **Client-side gerenderde sites** leveren weinig op: de crawler leest de HTML
  zoals de server hem stuurt, zonder JavaScript uit te voeren. Sites met
  server-side rendering of statische generatie werken het best.
- **Een grote site indexeren kost tijd** — vooral het embedden. Begin met een
  lage `maxPages`, controleer de resultaten via `/api/search?q=…`, en schaal op.
- **`numCtx` bepaalt hoeveel fragmenten passen.** Zet je `topK` hoog, verhoog dan
  ook `numCtx`, anders worden fragmenten stilletjes weggeknipt.
