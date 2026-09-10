# Bronnen en ingest-API — ontwerp

Datum: 2026-09-08

De app haalt geen inhoud meer op. Crawlen, mappen lezen en Jira bevragen worden
scripts; de app krijgt zijn inhoud via een REST-API en doet vanaf daar de rest:
extractie, chunking, embedden, opslaan, zoeken, antwoorden.

`sites[]` wordt `sources[]`: een lijst gedeclareerde bronnen met een `id` die
jij opschrijft. Content pushen kan alleen naar een bron die daar staat.

## Waarom

**Ophalen en begrijpen zijn twee verschillende taken.** De app is nu allebei, en
dat is te zien: `crawler.ts` is met 750 regels het grootste bestand, `indexer.ts`
draagt een runlus met verse-heidsregels en opruimbeveiligingen, en `log.ts` weet
hoe een crawlregel eruitziet. Niets daarvan gaat over antwoorden geven.

**Een afgeleide sitesleutel is een bron van stille fouten.** De sleutel is nu een
URL of `folder:` plus een pad, en dat pad hing aan `process.cwd()` — dezelfde
config in een container gaf een andere sleutel, waarna `pruneSitesExcept` de
complete index opruimde zonder één melding. Een `id` die in de config staat kan
dat niet.

**En het maakt Kubernetes eenvoudig.** De app heeft alleen nog de twee
modelendpoints en een volume nodig. Wat er binnenkomt bepaal jij, van je laptop
of straks uit een cronjob.

## De bronnenlijst

```json
"sources": [
  { "id": "jira",       "title": "Jira" },
  { "id": "confluence", "title": "Confluence" },
  { "id": "astro-docs", "title": "Astro documentatie" }
]
```

Beide velden zijn verplicht. `id` moet voldoen aan `[a-z0-9-]{1,64}`.

**`id` is permanent.** Hij staat in `pages.source` van elke opgeslagen pagina.
Verander je hem, dan is de oude inhoud wees en ruimt de volgende start hem op.
Er komt bewust géén `renameFrom`: één pad dat zelden gedraaid wordt, is één pad
dat zelden klopt. Een id wijzigen betekent opnieuw pushen.

**Een bron weghalen is het verwijdermechanisme.** Er is geen `DELETE` per item.
Haal je een bron uit `sources[]`, dan verdwijnt bij de volgende start alles wat
eronder hing. Dat is de enige plek die inhoud wist, en hij meldt wát hij weghaalt.

**`title` is nu gewoon de titel.** De hele voorrangsregeling — config-override,
dan de gecrawlde titel, dan de kale sleutel — vervalt met het crawlen. Daarmee
verdwijnen `meta`-sleutel `siteTitle:<sleutel>`, `getSiteTitle`, `setSiteTitle`,
`setTitleOverrides` en `siteLabel()`. Wat de bezoeker leest staat in de config,
punt.

## Naamgeving: twee dingen heetten "bron"

`sources[]` is de herkomst van inhoud. Maar de lijst onder een antwoord heet in
de code óók `Source` (`search.ts`), staat in `public/sources.js`, en in de UI
onder `bronnen`. Twee betekenissen voor één woord, in dezelfde codebase.

Voorstel:

- **Herkomst** = `source` / `sources`. Config, API, `pages.source`, de
  bron-keuze in de UI.
- **Verwijzing onder een antwoord** = `citation`. `Source` in `search.ts` wordt
  `Citation`, `public/sources.js` wordt `public/citations.js`, `groupByPage`
  blijft wat het is.
- **In de UI-teksten** houdt de bron-keuze "Bronnen" (nl) / "Sources" (en) /
  "Quellen" / "Sources" / "Fuentes", en wordt de lijst onder het antwoord
  "Gebruikte pagina's" / "Pages used" / "Verwendete Seiten" / "Pages utilisées" /
  "Páginas utilizadas". Dat haalt de botsing ook uit beeld, en het is preciezer:
  die lijst bevat pagina's.

Dit raakt `bronnen`, `bronnen.voet`, `bronnen.refs` en `bron.aria` in vijf talen.
Wil je de oude woorden houden, dan is dat één regel in dit ontwerp — maar dan
staat er twee keer "Bronnen" op hetzelfde scherm met een andere betekenis.

## De API

```
POST /api/ingest/:source
Authorization: Bearer $SITEMIND_INGEST_TOKEN
Content-Type: application/json

{ … }   of   [ { … }, { … } ]
```

`:source` moet in `sources[]` staan. Onbekend = **HTTP 404 met de lijst bekende
id's** in de body. Nooit vanzelf aanmaken: dat inhoud bij een gedeclareerde bron
hoort, is het hele punt.

Antwoord:

```json
{
  "stored": 1,
  "skipped": 1,
  "failed": 1,
  "results": [
    { "url": "…", "status": "stored",  "chunks": 7 },
    { "url": "…", "status": "skipped", "reason": "ongewijzigd" },
    { "url": "…", "status": "failed",  "reason": "veld \"body\" ontbreekt" }
  ]
}
```

Eén kapot item is één `failed`, geen afgebroken verzoek. HTTP 200 zolang het
verzoek zelf klopte; 4xx alleen voor het verzoek als geheel (geen token, geen
geldige JSON, onbekende bron). Synchroon verwerken, geen wachtrij — de aanbieder
krijgt de echte fout terug in plaats van een 202 en een fout die alleen in de
serverlog belandt.

### Het itemformaat

```json
{
  "id": "10001",
  "url": "https://jira.bedrijf.nl/browse/PHOPSPAC-123",
  "title": "PHOPSPAC-123 — Titel van het issue",
  "lastUpdated": "2026-09-07T10:03:00Z",
  "format": "text",
  "body": "Key: PHOPSPAC-123\n\nSummary: ...\n\nIssue type: Bug"
}
```

| veld | verplicht | betekenis |
| --- | --- | --- |
| `url` | ja | Absoluut. De identiteit waarop ontdubbeld wordt, en de link in de verwijzingenlijst. Een relatieve URL stuurt de lezer naar SiteMind zelf en dat is aan de klik niet te zien — dus een fout, geen waarschuwing. |
| `body` | ja | De inhoud. |
| `format` | nee | `"text"` (standaard) of `"html"`. |
| `title` | nee | Wordt als `<title>` ingevouwen, zodat `extractPage` hem vóór de URL-fallback vindt. |
| `lastUpdated` | nee | ISO-8601. Stuurt de ranking én het overslaan van ongewijzigde items. |
| `id` | nee | Informatief; verschijnt in meldingen omdat `10001` prettiger leest dan een lange URL. Ontdubbelen blijft op `url`. |

Een onbekend veld is geen fout — de aanbieder mag meer weten dan de app.

`"text"` wordt ge-escaped, gesplitst op lege regels, elk blok een `<p>`, enkele
regeleinden `<br>`. Zonder die splitsing plakt `Key: PHOPSPAC-123` aan
`Summary:` en bestaat het BM25-token niet meer — dezelfde bug als bij cheerio's
`.text()`.

`format` bestaat omdat platte tekst geen koppen kent, en een kop is het bewijs
dat een sectie echt is (de chunkingregel in `CLAUDE.md`). Voor een Jira-issue
maakt dat niets uit, voor een wikipagina of een gecrawlde pagina wel — die komen
binnen als `"html"`.

### Overslaan bij ongewijzigde `lastUpdated`

Is `lastUpdated` gelijk aan de opgeslagen `source_updated`, dan antwoordt de
server `skipped: ongewijzigd` en embedt niets. `?force=1` negeert dat.

Zonder deze regel kost een nachtelijke run 4000 keer embedden voor 20
wijzigingen, en begint een half afgebroken run weer vooraan. Kosten: één
vergelijking; de kolom is er toch al voor de ranking.

Een item **zonder** `lastUpdated` wordt altijd verwerkt — er is niets om mee te
vergelijken, en stilzwijgend overslaan zou betekenen dat zo'n bron nooit meer
wordt bijgewerkt.

### Token

`SITEMIND_INGEST_TOKEN` is verplicht. **Staat de variabele niet, dan bestaan de
routes niet** — uit, niet open. Elk bestaand endpoint leest; dit is het eerste
dat schrijft, en het schrijft in de index die alle bezoekers lezen. Wie mag
pushen, bepaalt wat het model straks mét bronvermelding citeert.

Geen lege standaardwaarde in het image: dan is "vergeten te zetten" niet te
onderscheiden van "bewust uit". De vergelijking gebruikt `timingSafeEqual`.

## Recency in de ranking

`pages` krijgt `source_updated INTEGER`; `StoredChunk` draagt hem mee.

In `search.ts`, ná de RRF-fusie en vóór het afkappen op `topK`:

```
w      = exp(-ln2 * leeftijdDagen / halfLifeDays)   // 1 nu, 0,5 op de halfwaardetijd
factor = 1 + boost * (2w - 1)                        // 1+boost nu, 1 op halfwaardetijd, 1-boost oud
score  = rrfScore * factor
```

- **Het middelpunt ligt op 1**, zodat een pagina zonder `lastUpdated` neutraal is
  en niet benadeeld wordt omdat hij toevallig geen datum draagt.
- **Het is een herweging van wat al gevonden is**, geen derde RRF-lijst: een
  gloednieuw maar irrelevant item kan de top-K niet binnenkomen, alleen erbinnen
  stijgen.

Config: `search.recency: { boost: 0.15, halfLifeDays: 180 }`. Beredeneerd, niet
gemeten. `boost: 0` zet het uit en moet de oude volgorde exact reproduceren.

`search.ts` verandert van "afkappen tijdens de lus" naar "chunks ophalen,
herwegen, sorteren, dán afkappen", want de leeftijd zit in de chunkrij.

Een verwijderd Jira-issue blijft hierdoor staan en kan een bronlink opleveren die
404 geeft. De weging degradeert het (naar `0.85 ×`) maar verwijdert het nooit.
Dat is een keuze. Een latere waardering per bron past op dezelfde plek: `factor`
wordt dan een product van leeftijd en waardering.

## Wat uit de app verdwijnt

- `src/crawler.ts` — verhuist naar het crawlscript, ongewijzigd van inhoud.
- `src/folder.ts` — vervalt; een map lezen doet het pushscript.
- `src/cli-index.ts` — vervalt.
- `src/indexer.ts` — de runlus, `CrawlSummary`, `pruneExcept` met URL-set, de
  verse-heidsregel op `maxAgeHours`, de oogstvergelijking en de
  transiënte-foutbewaking vervallen. Wat overblijft is één functie:
  `indexPage(item, sourceId)` — extractie → chunking → embedden → `upsertPage`.
- `src/log.ts` — `diagnose()` en de crawlregels verhuizen naar het crawlscript.
- `POST /api/reindex`, `GET /api/progress` (SSE) en `indexer.getProgress()`.
- In `sitemind.config.json`: het hele `crawl`-blok, plus `scope`, `include`,
  `exclude`, `maxPages`, `url` en `path` op de bronnen.
- In de UI: de indexeerbalk en zijn i18n-sleutels `index.bezig`, `index.opbouw`,
  `index.leeg`, `index.klaar`, `index.pil`, `index.balk` — in vijf talen.
  `index.trefwoord` blíjft: die zegt dat er zonder vectoren gezocht wordt.
- `store.renameSite()`, `getSiteTitle`, `setSiteTitle`, `setTitleOverrides`,
  `siteLabel`, `siteKeyOf()`.

`explainEmptyIndex()` moet iets anders zeggen. Niet "draai de indexer", maar dat
er nog niets naar `/api/ingest/<id>` gepusht is — anders is een lege index een
doodlopend spoor.

## Hernoemen: de volledige lijst

**Database** (`data/` wordt weggegooid, dus geen migratie): kolom `pages.site` →
`pages.source`.

**`src/store.ts`:** `StoredChunk.site` → `.source`; `StoredChunk.siteTitle` →
`.sourceTitle`; `IndexStats.sites` → `.sources` (`{ id, title }` in plaats van
`{ key, title }`); `countPages(site)` → `countPages(source)`;
`pruneExcept(site, keepUrls)` → `removeSource(source)` (de URL-set had alleen
zin na een crawl); `siteKeys()` → `sourceIds()`; `pruneSitesExcept(sites)` →
`pruneSourcesExcept(sources)`; de `sites`-parameters van `keywordSearch`,
`vectorSearch` en de `vectorCache` → `sources`.

**`src/search.ts`:** parameter `sites` → `sources`; interface `Source` →
`Citation`; `buildSources` → `buildCitations`; `Hit.siteTitle` → `.sourceTitle`.

**`src/config.ts`:** `AppConfig.sites` → `.sources`; `WebSite` en `FolderSite`
vervallen en worden één `Source { id, title }`; `isFolderSite` vervalt.

**`src/server.ts`:** queryparameter `?sites=` → `?sources=` op `/api/search` en
`/api/ask`; `/api/config` geeft `sources` in plaats van `sites`.

**`public/app.js`:** `state.sites` → `.sources`; `renderSitePick` →
`renderSourcePick`; `syncSitePick` → `syncSourcePick`; de URL-parameter `sites`
→ `sources`.

**`public/sources.js`** → `public/citations.js`.

**`public/i18n.js`:** `sites.label`, `sites.alle`, `sites.aantal` →
`sources.*`, in vijf talen, met de nieuwe woorden uit de naamgevingssectie.

Gedeelde links met `?sites=` breken. Dat is hier geen verlies: elke sleutel
verandert toch, dus zo'n link zou naar een bron wijzen die niet meer bestaat.
Een alias die beide accepteert koopt dus niets.

## De scripts

Beide lezen hun omgeving uit `.env` met `process.loadEnvFile()` — ingebouwd in
Node, dus geen `npm install` (zie de waarschuwing over `npm install <pkg>` in
`CLAUDE.md`).

**`.env` moet in `.gitignore`.** Daar staat het ingest-token in. Dat bestand
staat er nu niet in en dat is de eerste wijziging.

```
SITEMIND_URL=http://localhost:4173
SITEMIND_INGEST_TOKEN=…
SITEMIND_USER_AGENT=sitemind-crawler/0.1 (+local)
SITEMIND_CRAWL_TIMEOUT_MS=20000
SITEMIND_CRAWL_CONCURRENCY=4
SITEMIND_CRAWL_DELAY_MS=150
SITEMIND_INSECURE_TLS=0
```

### `src/cli-crawl.ts`

```bash
npm run crawl -- --source astro-docs --start https://docs.astro.build/en/ --max 200
npm run crawl -- --source intranet --start https://intranet/docs/ --scope / --exclude '/archief/'
```

Gebruikt `crawler.ts` ongewijzigd en pusht elke opgehaalde pagina als
`{ url, format: "html", body: html }`. `diagnose()` verhuist mee: een lege oogst
moet zichzelf blijven verklaren, en dat hoort bij wie ophaalt.

`--insecure-tls` blijft procesbreed werken (`NODE_TLS_REJECT_UNAUTHORIZED`) en
wordt één keer per run gemeld — maar het raakt nu alleen dit script en niet meer
de verbinding met de modelserver. Dat is een verbetering die je expliciet moet
noemen in de README.

### `scripts/push.js`

Platte JavaScript, en **zonder één import uit `src/`**. Daardoor is het één
bestand dat je naar elke machine met Node kopieert en draait: geen `npm ci`,
geen `tsx`, geen repo. Die eigenschap is de reden dat het geen TypeScript is en
moet bewaakt blijven — één import uit `src/` maakt hem stuk.

De prijs is dat er geen typecheck op zit. Dat heeft hier al gekost: de
kopieerknop in de UI kopieerde maandenlang `undefined` omdat `state.markdown`
hernoemd was naar `state.raw` en niets dat merkte. Klein houden, en de tests zijn
de enige rem.

```bash
node scripts/push.js                                   # vraagt wat ontbreekt
node scripts/push.js --source jira ./export/jira       # map, recursief .json
node scripts/push.js --source jira ./export/jira.json  # één bestand: object of array
node scripts/push.js --source jira ./x --dry-run       # lezen en tellen, niets sturen
node scripts/push.js --source jira ./x --force         # ?force=1
```

**Zonder argumenten vraagt het wat het mist, in deze volgorde:**

1. **Endpoint** — voorstel uit `SITEMIND_URL`, anders `http://localhost:4173`.
2. **Token** — voorstel uit `SITEMIND_INGEST_TOKEN`; invoer gemaskeerd.
3. `GET /api/ingest` met dat token. Eén aanroep die het token **valideert** én de
   bronnenlijst levert. Daarom een eigen endpoint en niet `/api/config`: zo merk
   je een fout token vóórdat je alles hebt ingevuld, niet bij item 1.
4. **Bron** — genummerde keuze uit die lijst.
5. **Bestand of map** — bestaan gecontroleerd, items geteld.
6. **Bevestiging** — `412 items naar 'jira' op http://…  [j/N]`. `--yes` slaat
   dit over.

Wat op de opdrachtregel of in `.env` staat, wordt niet gevraagd. Staat alles er,
dan is er geen enkele vraag.

**Zonder TTY wordt nooit gevraagd.** Uit een cronjob is wachten op invoer die
nooit komt geen vraag maar een vastloper. Ontbreekt er dan iets, dan is dat een
fout die het ontbrekende veld noemt, met exitcode ≠ 0.

Vier verdere regels:

- **Eén item per verzoek, sequentieel.** De server embedt synchroon; parallel
  pushen laat je eigen verzoeken vechten om hetzelfde embed-endpoint. Geen
  `--concurrency`-knop tot iets bewijst dat hij nodig is.
- **Alles lokaal valideren vóór het eerste verzoek.** Anders ontdek je een
  typefout in item 3000 na drie uur. Meldingen noemen `bestand.json#12`.
- **Herkansen op 5xx en netwerkfouten, nooit op 4xx** — dezelfde regel als
  `ModelError.status`: een 400 herhalen geeft dezelfde 400.
- **Afsluiten met `verzonden / overgeslagen / mislukt`**, mislukte items
  opgesomd, exitcode ≠ 0 bij fouten zodat een cronjob alarmeert.

Voortgang volgt de twee kanalen uit `CLAUDE.md`: op een TTY één regel die
zichzelf overschrijft, zonder TTY een regel per 50 items. Niet één stroom die
zich voor allebei uitgeeft.

### `GET /api/ingest`

```
GET /api/ingest
Authorization: Bearer $SITEMIND_INGEST_TOKEN

{ "sources": [ { "id": "jira", "title": "Jira" } ] }
```

**De lijst komt uit de config, niet uit de index.** `stats().sites` leest nu
`SELECT DISTINCT site FROM pages`, en dan bestaat een bron die nog leeg is niet —
precies de bron waar je voor het eerst naartoe wil pushen. Dat geldt ook voor
`/api/config`: de bron-keuze in de UI moet elke gedeclareerde bron tonen, met
`0 pagina's` als het er nul zijn, in plaats van hem te verzwijgen.

### `src/cli-crawl.ts` blijft TypeScript

Dit script drijft `crawler.ts`: 750 regels met de linkdekking-, scope- en
cyclusregels erin. Platte JS zou betekenen dat je óf `tsx` alsnog meesleept — en
dan is de winst van een standalone bestand weg — óf `crawler.ts` detypet, en dat
is de typecheck opgeven op het lastigste bestand van het project. Het draait dus
via `npm run crawl`, uit de repo, zoals nu.

## Dockerfile

`COPY --from=index /app/data ./data` bakt de index ín het image. Dat is nu stil
dataverlies: elke pod-herstart zet `data/` terug op de build-versie en alles wat
sindsdien gepusht is, is weg — zonder fout, want het image is per definitie
"correct". De hele indexstap vervalt trouwens: de app kan niet meer crawlen.

Nieuw:

- Eén target. Geen ingebakken index, geen `ARG SITEMIND_EMBED_HOST`, geen
  netwerk of Ollama tijdens de build.
- `/app/data` bestaat leeg, eigendom van uid 10001, met `VOLUME /app/data`.
- De kopregels beschrijven nu een app die inhoud ontvángt; het hele
  "twee modellen worden er één"-verhaal klopt niet meer.
- De toelichting boven `data/` in `.dockerignore` beschrijft de oude bouwwijze.
- De opmerking bij `HEALTHCHECK` zegt dat `/api/status` pas `ok` geeft als er een
  modelverbinding staat. Dat klopt niet: de handler geeft altijd HTTP 200 en zet
  `ollama.ok` in de *body*. Het gedrag is goed — een vLLM die even weg is mag
  geen restartlus veroorzaken — de toelichting niet.

## Kubernetes

- **Eén replica.** SQLite met WAL verdraagt precies één schrijver; een
  `ReadWriteMany`-volume met twee pods is geen schaalvergroting maar corruptie.
  PVC met `ReadWriteOnce`, `replicas: 1`.
- **`fsGroup: 10001`**, anders is het gemounte volume niet schrijfbaar voor de
  `sitemind`-gebruiker en faalt de app pas bij de eerste schrijfactie.
- **`data/` is drie bestanden** — `index.db`, `index.db-wal`, `index.db-shm`.
  Een `emptyDir` gooit de index bij elke herstart weg.
- **`SIGTERM` is al goed:** de handlers hangen vóór `connectOllama()`, dus een
  pod-termination checkt de WAL netjes in.

## Migratie

`data/` wordt weggegooid en alles opnieuw gepusht. Geen `renameFrom`, geen
kolommigratie, geen dubbel pad. Voorwaarde: de Confluence-export moet vóór de
omschakeling via `cli-push` kunnen — anders verlies je die inhoud tot het
exportscript is omgezet.

## Volgorde van uitvoeren

1. `.env` in `.gitignore`. (Eerst, anders staat het token er ooit in.)
2. `sources[]` in `config.ts`; `WebSite`/`FolderSite`/`isFolderSite` eruit.
3. `store.ts`: kolom `source`, `source_updated`, de hernoemingen, de
   titelmechaniek eruit.
4. `indexPage()` uit `indexer.ts` trekken; de rest van de indexer eruit.
5. `POST /api/ingest/:source` en `GET /api/ingest`, met token.
6. `scripts/push.js`.
7. `cli-crawl.ts`; `crawler.ts` losknippen van de indexer; `folder.ts` eruit.
8. `search.ts`: `sources`-parameter, `Citation`, recency.
9. UI: hernoemen, indexeerbalk eruit, i18n in vijf talen.
10. Dockerfile, `.dockerignore`, README.

Stap 2 t/m 4 breken de app tussentijds; dat is onvermijdelijk bij een
schemawijziging. De tests moeten aan het eind van elke stap groen zijn, niet
tussendoor.

## Tests

| # | wat |
| --- | --- |
| 1 | Item met alleen `url` en `body` wordt opgeslagen onder de juiste `source`. |
| 2 | `body` als tekst: `Key: PHOPSPAC-123` overleeft als eigen BM25-token, niet vastgeplakt aan `Summary:`. |
| 3 | `format: "html"` gaat ongemoeid door de extractie. |
| 4 | Array met één kapot item: één `failed`, de rest `stored`. |
| 5 | Relatieve `url` is `failed`, met een reden die "absoluut" noemt. |
| 6 | Onparseerbare `lastUpdated` is `failed`, niet stil op nul. |
| 7 | Onbekend veld in het item is geen fout. |
| 8 | Tweemaal hetzelfde item: tweede keer `skipped: ongewijzigd`, geen embed-aanroep. |
| 9 | Idem met `?force=1`: wél opnieuw verwerkt. |
| 10 | Item zonder `lastUpdated` wordt altijd verwerkt. |
| 11 | Push naar een `:source` die niet in `sources[]` staat: 404, met de bekende id's in de body. |
| 12 | Geen `SITEMIND_INGEST_TOKEN` in de omgeving: de route bestaat niet (404). |
| 13 | Verkeerd token: 401. |
| 14 | `id` buiten `[a-z0-9-]{1,64}` in de config: opstartfout die het veld noemt. |
| 15 | Bron uit `sources[]` halen wist bij de start alles eronder, mét melding. |
| 16 | Recency: twee fragmenten met gelijke RRF-score, het nieuwste wint. |
| 17 | Een fragment zónder datum staat tussen een recent en een oud fragment in. |
| 18 | `boost: 0` reproduceert exact de volgorde van vóór deze wijziging. |
| 19 | `?sources=` filtert; weglaten betekent alles; de lege set is iets anders dan `null`. |
| 20 | `push.js`: map, los bestand en array leveren dezelfde itemlijst. |
| 21 | `push.js`: `--dry-run` verstuurt niets. |
| 22 | `push.js`: 500 wordt herkanst, 400 niet. |
| 23 | `push.js`: exitcode ≠ 0 zodra één item mislukt. |
| 24 | `push.js`: zonder TTY en met een ontbrekende instelling volgt een fout die het veld noemt, geen prompt. |
| 25 | `push.js`: alles op de opdrachtregel = geen enkele vraag. |
| 26 | `push.js` importeert niets uit `src/` — bewaakt, want dat is wat hem standalone houdt. |
| 27 | `GET /api/ingest` toont een bron uit `sources[]` die nul pagina's heeft. |
| 28 | `GET /api/ingest` zonder of met verkeerd token: 404 respectievelijk 401. |
| 29 | `cli-crawl`: een gecrawlde pagina komt als `format: "html"` de API in. |
| 30 | `cli-crawl`: de bestaande crawltests (linkdekking, scope, cyclus, `maxPages`, robots wordt niet opgehaald) blijven draaien tegen `crawler.ts`. |
| 31 | i18n: geen gat in vijf talen, en geen letterlijke zin naar `textContent` in `app.js` — de drie bestaande bewakers blijven gelden na het hernoemen. |

## Wat dit ontwerp niet doet

- Geen verwijderen per item; wel per bron, door hem uit `sources[]` te halen.
- Geen waardering per bron. Wel de plek ervoor: de factor in `search.ts`.
- Geen wachtrij of achtergrondverwerking. Pas als een synchroon verzoek meetbaar
  te lang duurt.
- Geen productkennis in de app of in de scripts. Wat Jira is, weet alleen het
  script dat de JSON schrijft, en dat staat buiten dit project.
