# SiteMind — werkafspraken en valkuilen

Lees dit voordat je iets wijzigt. Het staat vol met dingen die niet uit de code
blijken en die tijdens de bouw echt zijn misgegaan.

## Wat de app is

**De app haalt geen inhoud op — hij ontvángt.** Een script pusht pagina's naar
`POST /api/upload/<bron>`; de app extraheert, hakt, embedt, slaat op en
beantwoordt vragen met bronvermelding. De modellen draaien lokaal (Ollama) of op
een OpenAI-compatibele server; geen externe API's.

```
script → POST /api/upload/<bron> → extract → chunk → embed → SQLite
                                                               ↓
vraag → embed → BM25 + cosine → RRF → leeftijd → topK → LLM → pagina of antwoord
```

De bronnen staan in `sitemind.config.json` als `sources[]`, en meer dan
`{ "id", "title" }` is dat niet: waar de inhoud vandaan komt, weet alleen het
script dat pusht.

Zie `README.md` voor de configuratie en `OLLAMA.md` voor de modellen.

## Draaien en testen

```bash
npm start          # alleen de server; er wordt niets geïndexeerd bij het opstarten
npm test           # regressie- en HTTP-integratietests met lokale modelstubs
npm run typecheck

node scripts/upload.js --source jira ./export   # uploadt klaargezette items
```

**Altijd `npm test` én `npm run typecheck` vóór je klaar zegt.** Elke test dekt
een bug af die er echt in heeft gezeten; ze zijn niet decoratief.

**De typecheck ziet geen dode code, en die kost hier het meest.** In `indexer.ts`
stonden twee variabelen die wel werden gelezen maar nooit toegekend; `tsc` keurt
dat goed, en het gevolg — elke bron toonde zijn kale sleutel als label — was
alleen aan de draaiende app te zien. Dezelfde klasse fout kwam terug bij het
hernoemen naar `sources`: `state` in `app.js` had twee keer een sleutel
`sources` (de verwijzingen van het antwoord én het bronfilter), en de laatste
won — `ask()` wiste je filter vier regels nadat hij hem gezet had. Voeg je een
variabele toe die een beslissing verderop voedt, schrijf dan meteen de test die
die beslissing vastlegt.

**Node 24 of nieuwer is een harde eis, geen aanbeveling.** `node:sqlite` zat tot
22.13 achter `--experimental-sqlite` (daarvóór: `ERR_UNKNOWN_BUILTIN_MODULE` bij
het importeren, dus de app start niet), en de `timeout`-optie van
`DatabaseSync` kwam pas in 24.0 en wordt daarvóór stílzwijgend genegeerd —
vandaar dat `store.ts` óók `PRAGMA busy_timeout` zet. Verlaag `engines` niet.

`tsx` is verplicht om te draaien: de code gebruikt TypeScript parameter
properties (`constructor(private readonly cfg: AppConfig)`), en Nodes eigen
type-stripping ondersteunt die niet. `node src/server.ts` faalt dus met
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Testscripts met TS-syntaxis hebben de
extensie `.mts` nodig, anders klaagt esbuild.

## Invarianten die je niet mag breken

**Extractie — sitemeubilair binnen `<main>` is de duurste bug geweest.** Als
`<main>` de root is, zit álles erin, en de oude filter (`parents('article,main')
.length === 0`) verwijderde dan niets. Een linkermenu ín `main` werd zo op élke
pagina een fragment vol menulabels: zestig pagina's, zestig fragmenten die
"plugins" bevatten en er niets over zeggen, die met `topK: 8` het ene echte
fragment verdringen. Vandaar de splitsing: `CHROME_ALTIJD` (nav, footer,
sidebar, toc, breadcrumbs) gaat overal weg, `CHROME_BUITEN_INHOUD` (header,
aside, banner) alleen buiten de inhoud — een `<aside>` is op documentatiesites
een tip en hoort mee. Voeg niets aan de verkeerde lijst toe.

**Extractie — `.text()` van cheerio plakt blokkinderen aaneen.** `<li><div>
Plugins</div><div>Beheer de plugins</div></li>` werd "PluginsBeheer de plugins",
en dan bestaat het BM25-token `plugins` niet meer. `extractPage` zet daarom vóór
het wandelen regeleinden bij `<br>` en rond elk blokelement. `squash` ruimt ze
weer op en `tableToMarkdown` maakt er in cellen spaties van — haal je één van
die twee weg, dan breken de tabellen.

**Chunking — een kop is het bewijs dat een sectie echt is.** De ruisgrens van 40
tekens gooide `<h2>Plugins</h2><p>Niet ondersteund sinds 3.0.</p>` (34 tekens)
volledig weg, terwijl de kop precies de gestelde vraag is. De grens geldt nu
alleen nog voor fragmenten zónder kop; meubilair heeft er geen.

**Het bronfilter zit ín de zoekquery, niet erachter.** `store.keywordSearch` en
`store.vectorSearch` nemen een `Set<string>` van bron-id's. Filteren ná het
scoren zou `LIMIT` op de ongefilterde lijst laten slaan: vraag je om acht
fragmenten uit bron A en staan er vijftig van bron B bovenaan, dan houd je er
nul over. `null` betekent alles en is bewust iets anders dan een lege set —
niets selecteren bedoelt niemand als "zoek in niets", en dat zou een antwoord
opleveren dat zegt dat de bronnen er niets over vermelden. In de UI en de
API geldt dezelfde regel: alles geselecteerd = géén `sources`-parameter, zodat een
gedeelde link niet de bronnenlijst van vandaag bevriest en een nieuwe bron vanzelf
meetelt.

**Een bron is een declaratie, geen opdracht.** `sources[]` bevat niet meer dan
`{ "id", "title" }`. Er staat niet bij wáár de inhoud vandaan komt, want de app
haalt niets op — dat doet het script dat naar `POST /api/upload/<id>` pusht.
Zet `url`, `path`, `scope`, `maxPages`, `include` of `exclude` er niet terug:
`loadConfig` weigert ze bij naam, juist omdat "onbekende sleutel" je naar een
tikfout laat zoeken die er niet is.

**De `id` is permanent en wordt niet afgeleid.** Hij staat in `pages.source` van
elke pagina. Verander je hem, dan is de inhoud eronder wees en ruimt de volgende
start hem op. Er is bewust géén hernoemhulp: het oude `renameSite()` bestond om
een *afgeleide* sleutel over te zetten, en die bestaat niet meer. Een index van
vóór deze omzetting draagt nog een kolom `site` met zo'n afgeleide sleutel; de
store weigert die te openen met een fout die zegt wat je moet doen, want raden
zou inhoud onder de verkeerde bron laten landen.

**Verwijderen is expliciet.** Een bron uit `sources[]` halen ruimt die bron
bij de volgende start op. `DELETE /api/upload/:source/:id` verwijdert één item,
met hetzelfde Bearer-token als uploaden. Een ontbrekend item in een upload is
nooit bewijs dat het uit de bron verdwenen is. Verwijderen en uploaden delen een
lock op `(source, id)` zodat gelijktijdige wijzigingen niet door elkaar lopen.

**Het itemformaat leeft in `src/upload.ts`, en dat bestand kent geen enkel
product.** `{ url, body, format?, title?, lastUpdated?, id? }`. Vier dingen die
je niet mag laten glippen:

- `url` moet **absoluut** zijn, maar niet per se http of https. Een tweede
  brein adresseert zijn notities met een eigen schema
  (`obsidian://open?vault=…`) en dat is een prima link; een http-allowlist zou
  zo'n bron buitensluiten voordat je hem aansluit. Wat er wél uit moet is
  `javascript:`, `data:`, `vbscript:` en `blob:` — die `url` wordt een `href`
  in de verwijzingenlijst, en die tekst komt van buiten. Denylist dus, en hij
  staat op drie plekken: `src/upload.ts` (de echte grens), `scripts/upload.js`
  (om het lokaal al af te vangen) en `app.js` (tweede lijn bij het renderen).
  Vergeet je er één, dan lijkt het te werken tot je precies dat pad raakt —
  het script had zijn eigen kopie en keurde `obsidian://` af terwijl de server
  hem allang accepteerde.
- `id` is **verplicht**, net als `url` en `body`. Hij is de identiteit binnen
  de bron; zonder hem zou de URL die rol spelen, en dan levert een hernoemde
  pagina een tweede rij op met dezelfde inhoud. De URL-terugval staat nog wél in
  `store.vindPagina()`, voor rijen van vóór deze eis.

- **`format` mag ontbreken; dan raadt `detecteerFormat()` hem.** Dat raden is
  bewust asymmetrisch. Iets ten onrechte als `html` lezen kost je stílzwijgend
  inhoud — de tags worden gestript en er blijft een leesbare zin over, dus je
  merkt het niet. Andersom is het zichtbaar: dan staat `<p>` letterlijk in het
  antwoord. Bij twijfel dus `text`. Vandaar dat `HTML_TAG` een lijst met echte
  tagnamen eist en niet op een kale `<` afgaat: "vervang <jouwnaam> door…" is
  tekst, geen HTML. En wat er geraden is gaat mee terug in het antwoord
  (`detectedFormat`), zodat de uploader het meldt — een gok die niemand ziet is
  precies wat dit project nergens wil.

- `format` kent drie waarden. `text` (de standaard) wordt ge-escaped en per
  lege regel in een `<p>` gezet; zonder die blokgrenzen plakt `Key: PROJ-123`
  aan `Summary:` en bestaat het BM25-token `PROJ-123` niet meer — dezelfde bug
  als bij cheerio's `.text()`. `html` is voor wat al HTML ís (een gescrapte
  pagina, Confluence DC's `renderedFields`). `markdown` is de vorm voor een
  export die je zelf opbouwt: `## Kop` wordt een echte kop, zonder tags te
  ontsnappen in JSON.

  **Waarom dat uitmaakt heeft niets met de vector te maken.** Er komt geen enkele
  tag in de embedding: die krijgt `titel › kopje

tekst` als platte tekst. Wat
  een kop wél doet is twee dingen die platte tekst niet kán uitdrukken — waar
  een sectie begint, en hoe hij heet. Zonder koppen knipt de chunker op lengte
  (midden in een comment) en blijft `heading` leeg, zowel in de embedding als
  in de bronvermelding. Gemeten op één issue: plat gaf 1 fragment van 1134
  tekens zonder kopje, met koppen 6 fragmenten van 95-219 tekens.

  `markdown` hergebruikt `public/markdown.js` — dezelfde renderer als de UI
  voor modeluitvoer — in plaats van een tweede implementatie die eraf gaat
  wijken. De `[2]`-bronchips zitten daar achter `sourceCount`, en die staat hier
  op 0; een comment die "stap [2]" zegt wordt dus geen link. Markdown kent geen
  id op een kop, en juist dat maakt van een verwijzing "ergens in dit ticket"
  een link naar déze comment. Vandaar `## Comment — X {#comment-88530}`, de
  kramdown-notatie. Let op de regex `KOP_ANKER`: die moet `[^<]` gebruiken en
  niet `[\s\S]`, anders loopt hij over de volgende kop heen en landt het anker
  op het verkeerde fragment.
- `lastUpdated` dat niet te parsen is, is een **fout** en wordt niet stil nul:
  nul is 1 januari 1970 en duwt het item zo ver mogelijk naar beneden.
- Eén kapot item is één `failed` in de uitkomst, geen afgebroken verzoek. De
  aanbieder stuurt duizenden items en moet weten wélke afvielen.

Een onbekend veld is géén fout: de aanbieder mag meer weten dan de app. Het oude
veld `html` wordt wél bij naam geweigerd — "veld body ontbreekt" zou je naar een
tikfout laten zoeken in een bestand dat gewoon van vóór deze wijziging is.

**De identiteit van een pagina is `id` binnen de bron, niet de URL.**
`pages.external_id` is uniek per bron (partiële index; `NULL` mag zo vaak als het
wil, want niet elke bron stuurt een id). Zonder id valt het terug op de URL,
zoals vroeger.

Dat verschil bestaat om één reden: een Confluence-pagina hernoemen verandert
zijn URL — de titel zit erin. Op de URL vergelijken gaf dan een tweede pagina
met dezelfde inhoud terwijl de oude bleef staan, allebei citeerbaar, en aan het
antwoord niet te zien welke de echte was. Gemeten: dezelfde id met een nieuwe
URL geeft nu één rij, met de nieuwe URL, en de oude bestaat niet meer.

De URL is niet uniek: verschillende sources of item-ID's mogen hetzelfde
adres dragen. URL-terugval is alleen toegestaan naar een legacy-rij zonder ID
binnen dezelfde source. De migratie van `UNIQUE(url)` bewaart de primaire
pagina-ID, fragmenten, vectoren en metadata. Een URL-conflict mag nooit een
ander item verwijderen. Bronverwijzingen groeperen daarom op pagina-ID.

**Hervatten en vervangen zijn hetzelfde mechanisme, en dat is een hash.**
`pages.content_hash` is SHA-256 over `itemAlsDocument(item)` — dus over de
inhoud, de `format` én de `title`, want alle drie bepalen de fragmenten.
`ingestItem()` in `src/ingest.ts` beslist ermee:

- Zelfde hash → URL en datum bijwerken zonder opnieuw embedden; alleen als
  ook de metadata gelijk is, overslaan. Dít is hervatten: een afgebroken upload opnieuw
  draaien slaat over wat al binnen is. Geen `--resume`-vlag, geen staat in een
  bestand naast het script — die zou uit de pas lopen met de database zodra je
  `data/` herbouwt.
- Andere hash → opnieuw verwerken. Dít is vervangen, en het werkt óók als de
  bron zijn `lastUpdated` niet bijwerkt. Gemeten: één van twaalf items
  gewijzigd met een ongemoeide datum gaf `1 opgeslagen, 11 overgeslagen`.
- Ander embedmodel → altijd opnieuw. De oude vectoren vallen dan buiten
  `loadVectors` en de pagina zou onvindbaar worden terwijl hij er nog staat.
- `?force=1` negeert alles.

**Waarom de hash vóór `lastUpdated` gaat:** een hash is een feit, `lastUpdated`
is een bewering van de bron. Zonder inhoudshash wordt een item eenmalig opnieuw
verwerkt; ook de fingerprintcheck moet zo'n record opnieuw opvragen. Een gelijke
datum bewijst geen gelijke inhoud. Sla nooit een nieuwe transportfingerprint op
bij oude inhoud die nog niet met de upload vergeleken is.

Zonder dit alles kost een nachtelijke run 4000 keer embedden voor twintig
wijzigingen.

**`lastUpdated` houdt daarmee één taak over: de leeftijdsweging.** Verander je
alleen de datum, dan blijft de hash gelijk en wordt er niets opnieuw geëmbed —
dat is goed, want het document is identiek. Er staat een test op.

**Zonder `SITEMIND_ACCESS_TOKEN` bestaan de upload-routes niet.** Uit, niet
open. Elk ander endpoint van deze app leest; dit is het enige dat schrijft, en
het schrijft in de index die alle bezoekers lezen. Wie mag pushen bepaalt wat het
model straks mét bronvermelding citeert. Zet er geen lege standaardwaarde
neer — dan is "vergeten te zetten" niet te onderscheiden van "bewust uit".

**De bronnenlijst komt uit de config, niet uit `pages`.** `stats().sources` liep
eerst over `SELECT DISTINCT source FROM pages`, en dan ontbreekt precies de bron
waar nog niets in staat — dat is de bron waar je als eerste naartoe pusht, en je
kon hem dus nergens kiezen. Dat geldt voor `/api/config` (de bron-keuze in de
UI) én voor `GET /api/upload` (de lijst die `scripts/push.js` toont).

**`GET /api/upload` bestaat om het token te valideren én de bronnen te leveren,
in één aanroep.** Daarom een eigen endpoint en niet `/api/config`: zo merkt de
aanbieder een fout token voordat hij alles heeft ingevuld, in plaats van bij het
eerste item.

**Downloaden en uploaden zijn twee verschillende dingen, en maar één ervan
woont hier.** Een site of een systeem leegtrekken — Jira, Confluence, een
website — doet een eigen script, buiten dit project. Wat híer staat is het
uploaden: bestanden lezen en naar `POST /api/upload/<bron>` sturen. Er heeft
een tijdje een `npm run crawl` in gestaan die allebei deed; dat was een
categoriefout en hij is eruit. `crawler.ts`, `cli-crawl.ts` en `log.ts` staan
in de git-historie als je de crawlregels ooit terug wilt — die dekken echte
bugs af (linkdekking, padscope, een timeout die de body niet dekte) en zijn
niet gratis opnieuw te schrijven.

**`scripts/upload.js` is platte JavaScript en importeert niets uit `src/`.** Dat
is de hele reden dat het geen TypeScript is: zo kopieer je één bestand naar elke
machine met Node en draait het — geen `npm ci`, geen `tsx`, geen repo. Er staat
een test op die eigenschap, want hij is met één importregel weg. De prijs is dat
er geen typecheck op zit; klein houden is de enige rem.

**`server.maxUploadBytes` staat in de config, niet in de code.** Fastify staat
standaard 1 MB toe en dat is te weinig voor een lange Confluence-pagina; de
juiste grens hangt van je inhoud af en niet van de app. De grens geldt voor
het hele verzoek, ook als dat een array met items bevat.

**De uploader ontdubbelt op `id`, en alléén op `id`.** Hij deed het ooit op
`url`, en sinds `id` de identiteit is was dat de verkeerde sleutel: twee items
met dezelfde `id` vielen samen tot één pagina, de eerste verdween, en de run
meldde `1 new, 1 updated, 0 failed` — succes dus. Twee ids op één url zijn
juist toegestaan (de url is metadata), maar het is wél de enige weg waarlangs
dezelfde inhoud twee keer in de index komt. Daarom weigert het script het niet
maar telt hij het: `N item(s) share a URL with another id` in de slotregel, per
item onder `--verbose`. Gemeten: `ITEM-999` met de url van `ITEM-000` gaf twee
pagina's, allebei citeerbaar. De id-toekenning hoort dus stabiel te zijn in het
script dat de export maakt.

**Een timeout is geen mislukking, en het script doet daar nu iets mee.**
Gemeten met de standaardvlaggen (50 per batch, 4 tegelijk, 120 s) op 200
pagina's van Confluence-formaat tegen één embed-slot: alle vier de verzoeken
liepen tegen de deadline, de app had er intussen zestig opgeslagen, en het
script meldde `0 new, 200 failed` met exitcode 1. De app werkt door nadat de
client opgeeft en commit per item, dus een getimeoute batch staat er
gedeeltelijk. Twee gevolgen in `scripts/upload.js`:

- Na een timeout gaat die batch langs `POST /api/upload/:source/check`
  (read-only, vingerafdruk). Wat er staat telt als `skipped` met de reden
  `stored by the app before the client timed out`, en de slotregel noemt het
  aantal. De exitcode klopt daarmee weer.
- `GET /api/upload` meldt `embedConcurrency`, en zonder eigen `--concurrency`
  neemt het script dat als plafond. Meer gelijktijdige verzoeken dan
  embed-slots leveren geen doorvoer op (gemeten: 4× parallel 5,4 items/s,
  2× parallel 7,8 items/s), alleen wachttijd binnen de deadline. Een
  expliciete vlag wint; de keuze is dan van de gebruiker.

**Ctrl+C in de uploader drukt een samenvatting af.** Zonder handler eindigde
het proces op een voortgangsbalk, zonder één cijfer over wat er geland was.
Nu breekt één `AbortController` de lopende verzoeken af (samen met de
timeout via `AbortSignal.any`), gaat er niets nieuws meer de deur uit, en
staat er `Interrupted in Ns: … · N item(s) handled, M not sent`, exitcode
130. Bewust geen lokale staat: de database is de staat en een herhaalde run
slaat over wat er staat.

**Elk verzoek heeft een deadline.** `AbortSignal.timeout`, standaard 120s,
instelbaar met `--timeout` of `SITEMIND_TIMEOUT_MS`. Zonder deadline bleef de
uploader tegen een app waarvan het modelendpoint hangt oneindig staan — gemeten:
na 20 seconden nog steeds bezig. Een timeout wordt **niet** herkanst: drie
pogingen van twee minuten is zes minuten op één item dat waarschijnlijk niet
terugkomt, en dat hoeft ook niet: de volgende run vergelijkt opnieuw wat er staat. Een
timeout van een batch kan betekenen dat sommige items al zijn opgeslagen.

**`bodyLimit` staat op 8 MB en dat is een keuze, geen erfenis.** Fastify staat
standaard 1 MB toe; een lange Confluence-pagina haalt dat en kreeg dan een kale
`Payload Too Large` terug. De uploader vertaalt een 413 nu naar een melding die
zegt wat je eraan kunt doen.

**`--format` is een standaard, geen override.** Een upload is meestal in één
vorm, dus die hoort één keer op de opdrachtregel te kunnen — maar een item dat
zelf een `format` draagt weet het beter dan de aanroep, en een gemengde batch
moet blijven werken. `id` kan er bewust níet zo bij: die hoort bij het item en
niet bij de run.

**Het script wordt als los proces getest, niet geïmporteerd.** Hij roept
`main()` aan bij het laden, dus `testUploadScript()` draait hem met `execFile`
tegen een nagemaakte app die noteert wat er binnenkwam. Gebruik daar géén
`execFileSync`: die blokkeert de event loop, waardoor de stubserver in hetzelfde
proces het verzoek van het kindproces nooit kan beantwoorden — een deadlock die
eruitziet als een traag script. Vóór deze test raakte niets in de suite het
bestand dat je gebruikers als eerste in handen krijgen.

**De uitkomst per item is `new`, `updated`, `skipped` of `failed`.** Die vier
staan los omdat het antwoord op "wat is er met mijn upload gebeurd?" anders
halveert: bij een herhaalde run wil je zien wát er veranderde, niet alleen dát
er iets veranderde. De server weet het verschil doordat `beoordeel()` toch al
`store.pageState()` raadpleegt — bestond de pagina niet, dan is het `new`.

Bij `--force` blijft de oorspronkelijke beoordeling het eerlijke antwoord: een
item dat al bestond wordt `updated` gemeld, niet `new`.

Het script drukt standaard alléén `updated` en `failed` per regel af. Elke skip
opsommen zou de twee wijzigingen die je zoekt begraven onder vierduizend regels
"unchanged"; `--verbose` geeft ze alsnog allemaal, `--quiet` alleen de slotregel.

**`title` is gewoon de titel — er is geen laag meer onder.** De hele
voorrangsregeling (config-override, dan de gecrawlde titel, dan de kale sleutel)
bestond omdat de app crawlde en dus een paginatitel "zag". Dat is weg, en
daarmee `meta`-sleutel `siteTitle:`, `getSiteTitle`, `setSiteTitle`,
`setTitleOverrides` en `siteLabel()`. Nu geeft `server.ts` bij het opstarten
`store.setSources(cfg.sources)` door en leest `store.sourceTitle(id)` daaruit.
Gevolg: een titel bijstellen in de config werkt meteen bij de eerstvolgende
start. `title` is daarom ook verplicht — zonder zou de bron-keuze de kale id
tonen.

**De specifieke omgevingsvariabele wint van de algemene.** `SITEMIND_CHAT_HOST`
en `SITEMIND_EMBED_HOST` wijzen één endpoint aan; `OLLAMA_HOST` is de knop van
de Ollama-CLI en vult alleen in wat niemand apart zette. De embed-tak miste die
wacht, dus wie een remote embedder aanwees én een lokale Ollama in `OLLAMA_HOST`
had staan, embedde stilzwijgend tegen de verkeerde server — met vectoren die
nergens op slaan als gevolg, en zonder één melding. Zet je er een variabele bij,
geef hem dan dezelfde voorrang.

**`data/` is WAL en dus drie bestanden.** `index.db`, `index.db-wal` en
`index.db-shm`. In het image staan ze in `/data` (via
`SITEMIND_DB_PATH=/data/index.db`, búiten `/app`), zodat Kubernetes één
volumeMount doet en de config niet mee de container in hoeft. Alleen de eerste kopiëren terwijl de app draait verliest alles
wat nog niet ingecheckt is — gemeten: 80 van 300 pagina's. Netjes afsluiten
ruimt de WAL op, daarna is `index.db` op zichzelf compleet. Zet je hier ooit een
backupcommando neer, doe het dan met `VACUUM INTO` of met de app gestopt.

Daarom staan de `SIGINT`/`SIGTERM`-handlers in `server.ts` **vóór**
`await connectOllama()` en niet erna. Die await duurt tot `chat.startupTimeoutMs`
(30s) plus de warmup, en een groot model warmdraaien kost minuten. Stonden ze
erachter, dan kreeg Ctrl+C in dat hele venster Nodes standaardgedrag: `store.close()`
draait dan niet en de WAL wordt niet ingecheckt. Zet niets tussen `app.listen()`
en die lus in wat kan wachten.

Om dezelfde reden start de `Dockerfile` met `tsx` als PID 1 en **niet** met
`npm start`. Gemeten met `docker stop` (SIGTERM): via npm bleef de WAL staan
(`index.db` 4 KB, `index.db-wal` 119 KB, exit 1) omdat npm op het signaal
eindigt vóórdat het kindproces klaar is met afsluiten, en de container daarna
de rest doodt. `docker run --init` verandert daar niets aan (exit 143, zelfde
WAL). Met `node_modules/.bin/tsx src/server.ts` draait de handler wél af: één
`index.db`, geen `-wal`/`-shm`, exit 0. Zet er geen `npm` meer tussen.

**De leeftijdsweging heeft haar middelpunt op 1, en dat is de hele truc.**
`recencyFactor()` in `search.ts` draait `1 + boost * (2w - 1)` met
`w = exp(-ln2 * leeftijd / halfwaardetijd)`: `1 + boost` voor iets van nu, `1`
op de halfwaardetijd, `1 - boost` voor iets veel ouders. Een pagina **zonder**
datum krijgt precies `1`. Met een factor die alleen omhoog kan, zou elk gedateerd
item elke ongedateerde pagina verslaan puur omdat het een datum draagt.

Het is een herweging van wat al gevonden is, geen derde RRF-lijst: een
gloednieuw maar irrelevant item kan de top-K niet binnenkomen, alleen erbinnen
stijgen. Daarom is de volgorde in `search()` nu "chunks ophalen, herwegen,
sorteren, dán afkappen" en niet meer "afkappen tijdens de lus" — de leeftijd zit
in de fragmentrij. `search.minScore` geldt op de **gefuseerde** score, vóór de
weging; anders betekent dezelfde `minScore` per fragment iets anders.

`recencyBoost: 0.15` en `recencyHalfLifeDays: 180` zijn beredeneerd, niet
gemeten. `recencyBoost: 0` zet de weging uit en moet exact de oude volgorde
teruggeven; daar staat een test op. Het zijn twee losse velden en geen genest
object, omdat `mergeSection` ondiep is en `controleerTypen` naar primitieven
kijkt — een genest object zou ongecontroleerd binnenkomen.

**Store — FTS5 is optioneel.** Niet elke Node-build heeft het. Ontbreekt het,
dan draait zoeken vector-only in plaats van te crashen. Alles wat `chunks_fts`
aanraakt moet achter `this.hasFts`. Bij het openen herstelt de store de
trefwoordindex als die uit de pas loopt met `chunks`.

**De interface staat in vijf talen, de meldingen van de server niet.**
`public/i18n.js` draagt alle UI-tekst (nl, en, de, fr, es) plus de vlaggenlijst,
en staat los van `app.js` om dezelfde reden als `sources.js`: pure data plus één
functie, dus testbaar. In de HTML wijst `data-i18n="sleutel"` naar de inhoud en
`data-i18n-attr="placeholder:sleutel,aria-label:sleutel"` naar attributen — die
laatste omdat een onvertaalde placeholder juist níét opvalt. Drie regels:

- **Een gat valt terug op het Nederlands, niet op de kale sleutel.** Een
  Nederlandse zin in een Spaanse interface is vervelend; `index.klaar` in beeld
  is kapot. De regressietest weigert wél elk gat, want de terugval maakt een
  vergeten vertaling onzichtbaar.
- **Een vergeten markering valt in het Nederlands nóóit op**, want dan draagt de
  HTML de goede tekst al. Zo bleef het hero-zoekveld onvertaald: `data-i18n-attr`
  stond op het veld in de kop en niet op dat in het midden, omdat de twee één
  regel verschillend ingesprongen staan. Drie tests dekken dit nu af, en ze
  kijken alle drie de ándere kant op dan je zou denken: elke `placeholder` en
  `aria-label` in de HTML móét gemarkeerd zijn, elke sleutel in de tabel móét in
  de testlijst staan, en in `app.js` mag geen letterlijke zin meer naar
  `textContent`. Uitgezonderd is alles wat data is (sitetitel, modelnaam, de
  vraag) en alles wat van de server komt.
- **Menu's die één keer worden opgebouwd, wisselen niet vanzelf mee.**
  `pasTaalToe()` roept daarom `renderSitePick()` aan en niet `syncSitePick()`:
  die laatste raakt de vinkjes en de knop, maar niet de regel "Alle sites" ín
  het menu — die werd bij het laden van de config gezet en bleef daarna staan.
  Hetzelfde geldt voor een knop die zijn tekst tijdelijk vervangt: onthoud de
  sleutel, niet de tekst, anders keert na het herstellen de oude taal terug.
- **De gekozen taal weegt zwaarder dan de taal van de vraag.** `languageRule()`
  in `answer.ts` zet `Write in French.` zodra de bezoeker Frans koos, ook als
  hij Nederlands typte — hij kijkt naar een Franse pagina. Zonder keuze blijft
  het oude "volg de vraag". De code gaat door `isAnswerLanguage()` voordat hij
  de prompt raakt: dat is invoer van buiten en zou anders letterlijk in de
  systeemprompt belanden.
- **Die regel in de systeemprompt is niet genoeg — de eis moet ná de vraag.**
  Gemeten met `mistral-small:24b`: als bullet aan het eind van de systeemprompt
  gaven `lang=fr` en `lang=de` allebei een keurig Nederlands antwoord. Het
  laatste wat het model leest vóór het schrijft zijn de Nederlandse fragmenten
  en de Nederlandse vraag, en die taal spiegelt het. `languageDemand()` staat
  daarom als slotregel in de user-beurt, ná de vraag; daarmee kwam er wél Frans,
  Duits en Spaans uit. Twee regressietests bewaken dat hij er staat én dat hij
  ná de vraag staat. Let op het verschil met de waarschuwing hierboven over de
  `auto`-regel: dáár mag geen taal genoemd worden, hier juist wel — de bezoeker
  heeft hem expliciet gekozen.
- **De wachter in `route()` moet de taal meenemen.** Hij sloeg een herhaalde
  vraag over op vraag, modus, sites en weergave — maar niet op taal. Een
  taalwissel veranderde dus wél de knoppen en niet het antwoord, en dat ziet
  eruit als een half kapotte vertaling. `state.antwoordTaal` onthoudt in welke
  taal het antwoord dat in beeld staat geschreven is; die is apart van
  `state.taal`, want die laatste is al bijgewerkt als `route()` moet beslissen.
- **`?lang=` staat altíjd in de URL van een vraag**, in tegenstelling tot
  `sites`. Het antwoord ís in die taal geschreven, dus een gedeelde link zonder
  taal levert iets anders op dan hij belooft.

Wat níét vertaald is en dat ook niet hoort te worden: configfouten en de
terminalregels. Die zijn voor wie de app draait, niet voor
wie hem bezoekt. `emptyAnswer()` is de uitzondering — dat is het antwoord zelf.

**De opmaaktaal staat op drie plekken en moet synchroon blijven:**
`public/page.css` (de stijl), `skills/page-render.md` (wat het model weet), en
de allowlist in `public/sanitize.js` (wat overleeft). Voeg je een klasse toe op
één plek, dan doet hij zichtbaar niets — of erger, hij wordt stilletjes
weggefilterd.

**Modeluitvoer gaat nooit rechtstreeks de DOM in.** Het is tekst van een
taalmodel over inhoud van een vreemde website. `sanitizeHtml()` is niet
optioneel.

**De voorbeelden in `docs/` worden uitgevoerd, niet alleen gelezen.**
`testDocsVoorbeelden()` haalt elk ```json-blok uit `docs/*.md`, laat het door
`leesItems` gaan en chunkt het. Documentatie die niemand uitvoert veroudert
stil: een veld hernoemen en de voorbeelden waarmee iemand begint kloppen niet
meer. Voeg je een voorbeeld toe, dan valt het er automatisch onder. Dat betaalde
zich meteen terug — het JIRA-voorbeeld leverde vijf fragmenten op waar de tekst
vier beweerde, omdat de metadataregel boven de eerste kop op zichzelf overleeft.

**De statistiekpagina hangt aan `/api/stats`, niet aan `/api/status`.** Die
laatste wordt elke 15 seconden door elke open tab opgevraagd; de telling per
bron loopt over de fragmenten en kost op 800.000 fragmenten 137 ms tegen 6 ms
voor `stats()`. Prima als iemand er expliciet om vraagt, niet als
achtergrondgeruis. Zet er dus niets bij in `stats()`.

De pagina toont ook een bron die **niet meer in `sources[]` staat** maar nog
wel rijen heeft (`inConfig: false`). Dat is geen fout maar wel iets om te zien:
bij de volgende start wordt hij opgeruimd, en dat is de enige plek die een hele
bron wist.

`#stats` in de URL opent hem meteen — bookmarkbaar, en de enige manier om er
met headless Chrome een schermafdruk van te maken. De hash gaat via
`replaceState` en niet via `location.hash = …`: dat laatste vuurt `popstate`,
en `route()` zou de hele vraag dan opnieuw aan het model stellen.

## Conventies

- **UI-teksten, foutmeldingen en codecommentaar in het Nederlands** — met één
  scherpe uitzondering, zie hieronder.

**De taalgrens ligt bij het HTTP-protocol.** Álles wat over `/api/` gaat is
Engels: de veldnamen, de `status`- en `reason`-waarden, en de foutmeldingen.
`scripts/upload.js` is om dezelfde reden volledig Engels — commentaar, uitvoer,
gebruikstekst — want die tool wordt los gedistribueerd als open-source project.
Een Engelstalige tool die `reason: "ongewijzigd (zelfde inhoud)"` afdrukt is
geen tool die je durft te publiceren.

**Maar de site is meertalig, en dat botst.** Een Spaanse bezoeker die een
Engelse foutregel krijgt, is precies de halve vertaling waar de rest van dit
project tegen beschermt. Daarom draagt elke bezoekersfout naast zijn Engelse
`message` een `code` (`fout.geenvraag`, `fout.telang`, `fout.leeg`,
`fout.intern`); `showError()` in `app.js` zoekt die op in `i18n.js` en valt
terug op de Engelse tekst als hij hem niet kent. Die terugval is met opzet géén
kale sleutel in beeld: een nieuwe code van een nieuwere server hoort een
leesbare zin te geven, niet "fout.telang".

Twee meldingen dragen bewust **geen** code en blijven dus Engels: een
`ModelError` en de offline-melding. Die noemen een host en soms een commando
("start `ollama serve`"); dat is de vervolgstap voor wie de app draait, en
vertalen zou hem onherkenbaar maken. `explainEmptyIndex()` gaat om dezelfde
reden naar de log en niet naar de browser — een bezoeker heeft niets aan
"node scripts/upload.js".

Alles aan de andere kant van die grens blijft Nederlands: de terminalregels van
de server, `emptyAnswer()`, de configfouten, de UI. Zet dus geen Engelse tekst
in `server.ts` behalve in de antwoorden van de upload-route, en geen
Nederlandse tekst in `scripts/upload.js`.
- **Prompts naar het model in het Engels** — kleine modellen volgen Engelse
  instructies merkbaar beter. Noem in de taalregel géén voorbeeldtaal: "answer
  in Dutch if the question is Dutch" duwde `llama3.1:8b` naar Nederlands bij
  Engelse vragen.
- Commentaar legt uit *waarom*, niet *wat*. Zie de bestaande stijl.
- Foutmeldingen benoemen de vervolgstap. "De index is leeg" is een doodlopend
  spoor; `explainEmptyIndex()` laat zien hoe het wel moet.

**Een pagina die zijn tekst verliest moet opgeruimd worden.** `indexPage()`
roept `store.removePage` aan zodra er geen fragmenten overblijven. Zonder dat
werd hij niet ge-upsert (geen fragmenten) én niet opgeruimd, en bleef zijn oude
inhoud eeuwig staan — het model citeerde dan tekst die niet meer op de bron
staat, mét een bronlink die hem niet bevat.

De oude beveiliging "opruimen mag alleen na een gezonde crawl" is met de crawl
mee verdwenen: de app kent geen run meer met een begin en een eind, dus er is
ook geen oogst om mee te vergelijken. Losse verwijderingen lopen via het expliciete DELETE-endpoint — zie de bronnen-sectie hierboven.

**Vectoren dragen hun herkomst.** `pages.embed_model` zegt met welk model ze
gemaakt zijn, en `loadVectors(model)` filtert daarop. De oude
meerderheidsheuristiek op dimensie zag twee modellen mét dezelfde dimensie
(bge-m3 → mxbai, allebei 1024) niet eens en vergeleek ze gewoon met elkaar. Laat
dat filter staan, ook al lijkt het overbodig.

**Modelfouten dragen hun statuscode.** `ModelError.status` is `null` bij een
verbindingsfout en anders de HTTP-status. Daar hangt van af of de indexer een
herkansing doet (5xx wel, 4xx niet) en of de hint "start `ollama serve`" mag
zijn — antwoordde de server met een status, dan drááit hij en is die hint
misleidend. Bij protocol `openai` is die hint sowieso fout: daar start je niets
met `ollama serve`. En `chatStream` stuurt `think: false` alleen naar
Ollama-modellen die de capability `thinking` hebben; blind meesturen geeft
HTTP 400.

**Twee protocollen, één seam.** `src/provider.ts` is de enige plek die weet
wélke server wat doet; `src/ollama.ts` en `src/openai.ts` zijn kaal protocol en
`src/model.ts` is het gedeelde HTTP-werk. De rest van de app roept `embed()` en
`chatStream()` aan en merkt het verschil niet. Vier dingen die je niet mag
omdraaien:

- **Detectie toetst `/api/version` vóór `/v1/models`.** Ollama serveert óók een
  OpenAI-laag. Raadt de detectie daar "openai", dan gaat er *niets* stuk —
  alleen `keep_alive` en de `thinking`-capability verdwijnen, en dat merkt
  niemand tot een denkmodel de pagina minutenlang leeg laat.
- **De OpenAI-stroom is SSE, niet NDJSON.** `data: {…}` per regel, `[DONE]` als
  slot, token in `choices[0].delta.content`. En `stream_options.include_usage`
  moet mee, anders komt er geen `usage` en verdwijnt de afkapwaarschuwing die
  bij Ollama wél bestaat — stilzwijgend.
- **`num_ctx` bestaat niet bij OpenAI.** Daar ligt het venster vast bij het
  starten (`--max-model-len`); `chat.numCtx` is dan een *aanname over die
  server* die alleen het promptbudget in `answer.ts` begrenst. Loopt hij uit de
  pas, dan over- of onderschat je dat budget.
- **Ontdekken gebeurt één keer per endpoint** (`beslecht`, een WeakSet). Zonder
  die memoisatie kost elke vraag en elke embed-batch twee extra verzoeken om
  iets vast te stellen dat een proces lang niet verandert.

**Embedden gebeurt óók bij elke vraag.** Dit is het makkelijkst te vergeten
punt van de hele architectuur: `search.ts` embedt de vraag voordat er gezocht
kan worden, want die moet in dezelfde vectorruimte belanden als de fragmenten.
Een kant-en-klare index haalt het embed-model dus wel uit het *indexeer*pad,
maar niet uit het *vraag*pad. `"embed": null` is daarom een echte keuze en geen
optimalisatie: het schakelt vectorzoeken volledig uit en laat alleen FTS5 over.
De indexer schrijft dan pagina’s en FTS-fragmenten zonder embeddings, en zowel
de terminal als de UI zegt dat alleen op trefwoorden wordt gezocht. Valt FTS5 óók weg, dan is er niets meer om mee te
zoeken en waarschuwt de server apart — elk van de twee alleen is te overleven,
samen is het een dood product.

**De deadline per verzoek mag het antwoord niet doorknippen.** Een
fetch-signaal blijft ná de headers aan de body-stream hangen. Gemeten: een
gezonde stream die elke 100 ms een regel stuurt werd door een deadline van
500 ms afgekapt na 4 van de 20 stukjes. Bij een chat-antwoord is dat fataal —
1500 tokens op ~8 tok/s duurt ruim drie minuten tegen `REQUEST_TIMEOUT_MS` van
120 s — en omdat die fout géén status draagt zette `noteOllamaFailure` de app
daarna voor élke bezoeker op offline. `metDeadline()` geeft daarom een
`losKoppelen()` terug, en `post(..., streaming = true)` roept die aan zodra de
headers binnen zijn; vanaf dat punt bewaakt `IDLE_TIMEOUT_MS` de stilte. Zet
`streaming` alleen bij de twee `chatStream`-aanroepen, nooit bij `embed` of een
probe: daar moet de klok de body juist wél dekken.

**De vectorcache mag niet evicteren en niet herordenen.** `loadVectors` scant
élke zoekactie in `ORDER BY id`, en dat is het pessimale geval voor LRU.
Gemeten met een cache die de helft van de pagina's kon houden: 5% hitrate in
plaats van 50%, omdat elke miss precies de pagina wegwierp die een paar stappen
later weer aan de beurt was. Behouden-wat-er-staat houdt de kop van de scan
permanent resident. Ruimte komt vrij via de revisie-invalidatie; dát is het
enige dat inhoudelijk hoort te evicteren.

**`bumpRevision()` naast `recordChange()`, en dat verschil is geen detail.** De
zoekworker reset de héle cache als `PRAGMA data_version` opschuift terwijl
`vectorRevision` gelijk blijft — het vangnet voor schrijvers buiten de app. Een
schrijfactie van onszelf die alleen metadata raakt zag er precies zo uit: de
tak in `updatePageMetadata` die enkel `input_hash` bijwerkte markeerde niets,
waarna elke vraag tijdens een hervat-run de complete cache opnieuw van schijf
las. Raak je vectoren aan, gebruik `recordChange`; raak je alleen metadata aan,
gebruik `bumpRevision`.

**Een onafgevangen verwerping beëindigt het proces.** `connect()` gooit bewust
alles door wat géén `ModelError` is, en `scheduleReconnect()` roept
`connectOllama()` met `void` aan. Bereikbaar met de standaardinstellingen: de
warmup-embed loopt door dezelfde WorkQueue als de uploads, dus tijdens een
bulk-upload geeft hij `QueueFullError` — geen `ModelError`. `runConnect` vangt
daarom álles af en plant een herkansing, `scheduleReconnect` heeft een tweede
`.catch`, en `server.ts` doet `connectModels()` zonder `await` mét een
`.catch`. Haal geen van die drie weg: het proces stopt dan zonder dat de
`onClose`-hook draait, en dus met een niet-ingecheckte WAL.

**Een gestorven zoekworker start opnieuw, en `/api/status` zegt het.** `stopped`
werd gezet en nooit gewist, dus elke vraag faalde de rest van de procesduur
terwijl de statusbalk groen bleef — die leest de store op de hoofdthread. De
worker draagt de vectormatrices, dus OOM is hier het waarschijnlijkste einde en
juist dát is herstelbaar. `SearchWorker.health()` hangt onder `search` in
`/api/status`; in Kubernetes hoort de livenessProbe daarnaar te kijken.

**De inhoud van een passage staat tussen een hek.** `hit.text` ging rauw de
prompt in met `\n\n` als enige scheiding, dus wie in de bron mag schrijven kon
een volgende, niet-bestaande passage nabootsen: eigen nummer, eigen `Source:`,
een datum nieuwer dan elke echte pagina, en een eigen `URL:`. Citeerde het
model dat verzonnen nummer, dan koppelde `buildCitations` het aan een échte
pagina. `passageHek()` maakt per verzoek een onraadbare markering; `excerpt()`
zet hem om de inhoud en `CONTEXT_INTRO` legt uit wat hij betekent. De
budgetboekhouding blijft kloppen omdat `selectContext` dezelfde `excerpt()`
gebruikt voor de overhead — geef het hek dus mee aan allebei.

**De tokenschatting rekent dubbel bij veel interpunctie.** ~3 bytes per token
geldt voor lopende tekst; gemeten bovengrenzen zijn 2,68 voor een
markdown-tabel, 2,09 voor een id-lijst en 1,89 voor geminificeerde JSON — exact
wat een Confluence- of Jira-export oplevert. Onderschatten kost de systeemprompt
(Ollama kapt vooraan af, vLLM weigert met HTTP 400); overschatten kost één
fragment. Zie `tokenKosten()`; de afkaptak gebruikt dezelfde maat.

**`detecteerFormat` scheidt blok- van inline-tags, en kijkt langs code heen.**
Blok-tags schrijf je niet per ongeluk in markdown en beslissen meteen. `<br>`,
`<a>`, `<b>` en `<code>` komen juist wél in markdown voor: een `<br>` in een
tabelcel is de gangbare truc voor een regeleinde. Eén gezamenlijke lijst liet
een Jira-export als `html` lezen, waarna de koppen verdwenen, `heading` leeg
bleef en de chunker op lengte knipte in plaats van op sectie. Code wordt eerst
gestript, want op een documentatiesite is schrijven *over* `<div>` gewoon.

**`KOP_ANKER` mag inline-opmaak bevatten.** Met `[^<]` stopte de match bij de
eerste inline tag: `## Comment — **De Vries** {#comment-1}` kreeg geen `id`
(dus de verwijzing landde op de paginatop) én `{#comment-1}` bleef letterlijk
in de koptekst staan, en kwam zo in `chunks.heading`, in FTS én in de
embedding. De waarschuwing blijft gelden: niet `[\s\S]`, maar een negatieve
vooruitblik op een kopgrens.

**De ontdubbeling in `chunkPage` kijkt naar kop én anchor, niet alleen naar
tekst.** Koppen zijn geen blok, dus twee secties met dezelfde zin stonden pal
naast elkaar in `page.blocks`. Gemeten: "Windows → Niet ondersteund" gevolgd
door "Linux → Niet ondersteund" liet de hele Linux-sectie verdwijnen, waarna
een vraag over Linux het Windows-fragment mét bronvermelding opleverde.

**Onbekende sleutels zijn óók op topniveau een fout.** `mergeSection` weigert ze
binnen een sectie; `loadConfig` las het topniveau met de hand uit en
controleerde niets. `"serach": { "topK": 20 }` laadde zonder één woord, en
`"dbpath"` met een kleine p zette de index stil terug op het standaardpad in
plaats van op het volume.

**De dimensie van het embedmodel ligt vast in `meta`.** `pages.embed_model` is
een náám, en die verandert niet als het model eronder wél verandert. Komt er een
build met 768 dimensies onder dezelfde naam, dan krijgen de gewijzigde pagina's
768 en houden alle andere 1024; `vectorSearch` slaat afwijkende dimensies over,
dus vectorzoeken levert vanaf dat moment alleen die handvol op. Geen fout, geen
waarschuwing, en BM25 blijft werken — dus het ziet er gezond uit. `indexPage`
schrijft daarom `embedDim:<model>` en weigert een afwijking mét vervolgstap.

**`chunkPage` flusht vóór het toevoegen, niet erna.** Erna liep elk fragment met
de volle lengte van het laatste blok over `targetChars` heen — gemeten 2851 bij
een grens van 1400 — en maakte het knipwerk van `splitOversized` ongedaan. Een
tabel die niet in één fragment past krijgt bovendien zijn kopregel plus
scheidingsregel vóór élk stuk; zonder dat is alles ná het eerste stuk geen tabel
meer en kan het model niet zien wat kolom 3 betekent.

**`th` en `td` horen in `BLOKELEMENTEN`, en de descend-tak kijkt naar
`pre,table,h1..h6`.** Een tabel binnen een `li` of `blockquote` ging anders via
`$el.text()`: celtekst plakte aaneen tot "NaamStatus" en de kolomrelatie
verdween. Een kop binnen zo'n container bereikte `headingPath` nooit —
Confluence-panels renderen regelmatig als `blockquote` — dus miste dat fragment
zijn kopcontext én zijn deeplink, en gold de kop-uitzondering op de ruisgrens
niet.

**`find()` mét context is kwadratisch in het aantal directe broers.** Cheerio
sorteert dat resultaat met `compareDocumentPosition`, en dat zoekt per knoop
zijn index op in de kinderlijst van de ouder. Gemeten: 542 ms voor een vlakke
pagina met 8000 alinea's, tegen 192 ms met de `zoek()`-helper die documentbreed
zoekt en filtert. Ook een selector met nul treffers kostte 67 ms, want het zit
in het sorteren en niet in het matchen.

**`/api/stats` draait op de hoofdthread-store, niet via de zoekworker.** Die
worker handelt berichten strikt serieel af, en `detailedStats()` is een LEFT
JOIN met GROUP BY over alle fragmenten. Zolang die liep stond élke vraag stil.
De reden om het in de worker te doen (één connectie per database) gold niet:
`app.ts` heeft zijn eigen store. Er zit vijf seconden cache op.

**De koppelingsgeneratie bepaalt of een fout nog telt.** `noteOllamaFailure`
keek alleen naar `ollama.ok` op het moment van de fout. Een vraag die na 120 s
op zijn deadline liep terwijl de reconnect op t=15 s al geslaagd was, zette de
app alsnog voor iedereen op offline — op grond van een fout die 105 seconden
oud was. Elke route legt `koppelingGeneratie` vast vóór het werk en geeft hem
mee.

**Een SSE-afnemer die niet leest krijgt 30 seconden.** Wachten op `drain` met
alleen het close-signaal betekende wachten tot het OS de TCP-verbinding opgaf:
één slapende mobiele tab hield zo een van de twee antwoordslots uren bezet, en
de hartslag merkte het niet omdat die de write overslaat zodra
`writableNeedDrain` staat. Na de deadline volgt `destroy()`, want pas daarna
vuurt `close` en stopt `clientAbort` het werk erachter.

**Uploadbytes worden vóór het lezen begrensd.** De wachtrij begrenst het wérk;
de 429 viel pas ná het bufferen en parsen van de body. Met vier gelijktijdige
uploads plus zestien wachtenden konden er twintig verzoeken van
`maxUploadBytes` tegelijk in de app zitten. De `onRequest`-hook telt de
aangekondigde bytes; `bodyLimit` blijft de harde grens per verzoek.

**De system-role is niet universeel.** Gemma-achtige chat-templates weigeren
hem met HTTP 400 vanuit de Jinja-template. `provider.ts` probeert het één keer,
en vouwt daarna de systeemtekst in de eerste user-beurt (`vouwSysteemIn`). Die
retry is veilig omdat de 400 vóór het eerste token valt; verplaats hem niet naar
een plek waar er al gestreamd kan zijn.

**Historische meting vóór de zoekworker.** Gemeten op een synthetische
index van 800.000 fragmenten (ruwweg 200.000 Confluence-pagina's), 1024
dimensies, 3,7 GB database. Drie dingen bleken duur, en alle drie om een reden
die op kleine schaal onzichtbaar is:

- **`keywordSearch` deed twee joins die niets deden.** `JOIN chunks` en
  `JOIN pages` staan er alleen om op bron te kunnen filteren. Zonder filter
  kostten ze per treffer twee indexopzoekingen: **6308 ms → 35 ms** voor één
  zeldzaam woord. Bouw de query dus in twee vormen en laat de joins weg als
  `sources` `null` is.
- **`vectorSearch` maakte een object per fragment en sorteerde ze allemaal.**
  800.000 allocaties plus een sortering van 800.000 elementen om er 60 over te
  houden — meer werk dan de cosine zelf. Nu een top-K in twee vlakke arrays:
  **844 ms → 515 ms**, en de resterende tijd ís de cosine (los gemeten: 513 ms).
- **`stats()` groepeerde zonder index op `pages.source`**, en wordt elke 15
  seconden door elke open tab opgevraagd: **110 ms → 25 ms**.

De koude vectorzoekopdracht ging van 24427 ms naar 4459 ms, maar dat is een
bijvangst van minder allocatie. Sinds de review van 2026-09-10 draait retrieval
in een worker en worden vectormatrices per pagina bijgewerkt. De koude eerste
zoekactie blijft lineair, maar één upload veroorzaakt geen volledige herbouw
meer. `npm run benchmark` meet deze paden op tijdelijke data.

## Valkuilen die tijd hebben gekost

- **In `page.css` verliest elke `> * + *`-afstandsregel van de componentresets.**
  `.doc > * + *` is (0,1,0); `.doc p { margin: 0 }` en `.doc h1, .doc h2,
  .doc h3 { margin: 0 }` zijn (0,1,1) en wonnen dus altijd. Alleen elementen
  zónder eigen margeregel (`.grid`, `.callout`) kregen hun 30px — de lede
  plakte aan de titel en elke kop aan het blok erboven. Dat werd gemaskeerd
  met `margin-bottom: -12px` op de koppen, wat op documentniveau precies goed
  uitkwam (30 − 12 = 18) maar in elke container met een kleinere eigen afstand
  lekte: in een `.card` werd het 8 − 12 = −4 en schoof de kop óver zijn eigen
  alinea. Alle afstand staat nu in één blok onderaan `page.css`, elke regel
  mét typeselector zodat hij even zwaar weegt als de reset, van ruim naar krap
  gesorteerd. Verplaats dat blok niet naar boven, en zet er nooit een
  negatieve marge in. Containers hebben om dezelfde reden `.doc` ervoor
  (`.doc .card > * + *`), net als `.doc .tags`.
- **De bronmarkering kan niet op `:target` leunen.** Er stáát een
  `.source:target`-regel, maar die vuurt nooit: de klik gebruikt bewust
  `history.replaceState` in plaats van `location.hash`, anders levert de
  terug-knop een popstate op en gaat de hele vraag opnieuw naar het model. En
  `#bron-3` wijst naar een leeg `span.source-anchor` ín de regel, niet naar de
  regel zelf — vandaar `closest('.source')` in `markeerBron()`. Die ankertjes
  hangen **binnen `.source-title`** en niet los in `.source`: als direct kind
  zijn het flex-items, en dan telt de `gap: 8px` van de rij er wél tussen ook al
  zijn ze nul breed. Elke extra verwijzing duwde de sitenaam zo 8px naar links —
  gemeten met vier nummers: 37px marge rechts in plaats van 13px, waardoor de
  rechterrand per regel leek te verspringen. De gedwongen
  herberekening (`void rij.offsetWidth`) staat er omdat weghalen-en-terugzetten
  binnen één frame anders als "niets veranderd" telt en twee keer op hetzelfde
  nummer klikken zichtbaar niets doet.
- **`[hidden]` verliest van een eigen `display`.** `.offline { display: flex }`
  maakte het `hidden`-attribuut betekenisloos, en `<section class="results"
  hidden>` werd nooit zichtbaar gemaakt. Er staat nu
  `[hidden] { display: none !important; }` in `style.css`; laat dat staan.
- **Een bronregel noemt zijn site zodra er meer dan één is.** Twee sites kunnen
  allebei een pagina "Aan de slag" hebben, en dan staan er twee identieke
  regels waarvan je niet kunt zien welke welke is. `StoredChunk` draagt daarom
  `site` én `siteTitle`; dat label komt uit `meta` en is dus niet mee te joinen,
  vandaar dat `getChunks` het één keer per site opzoekt en niet per fragment.
  Bij één bron blijft het weg — dan staat op elke regel hetzelfde en is het ruis
  in plaats van antwoord. In de opmaak krimpt de sitenaam *niet* mee: de titel
  wrapt toch al over meerdere regels, en een tot "Handleiding Han…" afgekapt
  label beantwoordt de enige vraag die die kolom stelt juist niet.
- **De bronnenlijst groepeert per pagina, niet per fragment.** Het zoeken levert
  fragmenten: vier passages uit dezelfde handleiding zijn vier treffers, en
  ongegroepeerd stond die pagina vier keer in de lijst — met kopje, citaat én
  URL per regel. Daarmee stond er alles behalve het antwoord op de enige vraag
  die de lijst stelt: waar komt dit vandaan? `groupByPage()` staat in
  `public/citations.js` en niet in `app.js`, omdat `app.js` bij het importeren
  meteen de DOM aanspreekt en dus niet te testen is. Let op de `bron-N`-ids: het
  model citeert per fragment, dus één regel draagt meerdere nummers — het eerste
  als `id` op de link, de rest als leeg `span`-ankertje erbinnen. Haal die weg
  en een klik op `[2]` springt nergens meer heen.
- **`describeFetchError` woont in `src/netfout.ts`, niet in de crawler.** Zolang
  hij alleen daar stond, gaven een dichte Ollama-poort en een onbestaande host
  allebei hetzelfde nietszeggende "fetch failed".
- **De sanitizer zet `target`/`rel` ná de attributenlus.** De lus loopt over een
  momentopname, dus een `target` dát ín de tag ná de `href` stond wiste zijn
  eigen zojuist gezette waarde weer. En alleen `#bron-N` is een toegestaan
  anker: elk ander fragment gaat nergens heen (id's worden gestript) maar vuurt
  wél `popstate`, en dan werd de hele vraag opnieuw aan het model gesteld.
- **Onder het antwoord mag tijdens het streamen niets staan.** De bronnen komen
  vóór het eerste token binnen (gemeten: `sources`, dán 123 token-events), maar
  ze staan ónder het antwoord. Ze meteen neerzetten betekende dat ze de hele
  stream lang naar beneden geduwd werden. `renderSources` wordt daarom pas in
  `finish()` aangeroepen; het `sources`-event onthoudt alleen. Het aantal is wél
  meteen nodig, want de renderer maakt `[3]` alleen klikbaar als bron 3 bestaat.
- **`route()` draait vóór de netwerkaanroepen bij het opstarten.** Stond hij
  erna, dan zag je bij een gedeelde link met `?q=…` eerst het homescherm terwijl
  de config en de status onderweg waren, en ging de vraag pas daarná op weg.
  `ask()` heeft de config niet nodig — die vult alleen de modelnaam in.
- **De frontend heeft geen build en dus geen typecheck.** Hernoem je een veld in
  `state`, dan merkt niets het. Zo kopieerde de kopieerknop maandenlang
  `undefined` (`state.markdown` bestond niet meer, dat werd `state.raw`).
- **Opmaak kún je hier wél zien, en dat loont.** Er is geen testopstelling voor
  de UI nodig om een cascadefout te vinden — een los HTML-bestandje dat
  `style.css` en `page.css` inlaadt met wat representatieve opmaak erin, en
  dan:

  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless \
    --force-device-scale-factor=2 --window-size=900,1100 \
    --screenshot=na.png --allow-file-access-from-files fixture.html
  ```

  Zo kwam de specificiteitsfout hierboven boven water, en meteen nog twee die
  niemand gemeld had. Voor DOM-logica werkt dezelfde truc met `--dump-dom` en
  `--virtual-time-budget=2000`: laat het script zijn uitkomst in een `<pre>`
  zetten en lees die terug. Doe dit bij élke wijziging in `page.css` of
  `style.css`.
- **Ollama-fouten en afgebroken verzoeken zijn niet hetzelfde.** Een bezoeker
  die wegklikt levert een `AbortError`; die mag niet als `OllamaError` worden
  ingepakt, anders markeert de app Ollama als offline voor iedereen.
- **De server is stil tijdens het indexeren geweest.** Dat is niet te
  onderscheiden van een vastloper. De eerste poging hing de console aan
  `onProgress`, en dat werkte niet: die stroom is bewust afgeknepen (250 ms in
  de indexer, nog eens 3 s in de server) en draagt één veranderlijk
  `message`-veld, dus een run van twaalf pagina's kwam eruit als twee regels
  zonder één URL. Sindsdien zijn er twee kanalen en die hebben elk hun eigen
  taak — meng ze niet:
  - `onProgress` — afgeknepen momentopnamen voor de UI (SSE, statusbalk).
  - `onEvent` — losse `IndexEvent`s, niet afgeknepen, één per pagina. Hierop
    hing `src/log.ts`. Beide zijn met het crawlen mee verdwenen: de app heeft
    geen run meer met een begin en een eind, dus er is geen voortgang om te
    tonen. Wat een terminal nu te zien krijgt, zijn de regels van
    `scripts/upload.js`.
- **De gebruiker wil een exact itemtotaal en een vaste voortgangsbalk.**
  Daarom telt `countItems()` reguliere JSON-bestanden vooraf, inclusief arrays,
  met maximaal vier gelijktijdige reads. Alleen aantallen blijven bewaard;
  daarna leest de uploadpipeline bestanden opnieuw in zijn begrensde buffers.
  Deze expliciete wens vervangt de eerdere afspraak om alleen bestanden te
  tellen en vóór de eerste upload geen inhoud te lezen. Geen stille telfase:
  de terminal toont eerst `Counting items...` met de bestandsvoortgang.

  De uploadbalk telt afgeronde items, inclusief fouten, en toont percentage en
  `(processed out of total)`. Daaronder staan de vier statustellers, vast
  uitgelijnd. Losse itemregels alleen met `--verbose`; foutdetails blijven in
  het eindresultaat staan. Omgeleide output gebruikt geen cursorcodes.

  FIFO's en andere streams worden niet vooraf geopend: die zouden de telfase
  blokkeren of inhoud consumeren. Hun totaal is onbekend totdat ze gelezen
  zijn. De bestaande FIFO-test moet blijven slagen. De ID-controle blijft over
  de hele import bestaan, nooit per bestand; verschillende ID's mogen dezelfde
  URL dragen, ook binnen één batch.
- **`tests/` viel buiten de typecheck.** `tsconfig.json` had alleen `src` in
  `include`, dus een testfixture die niet meer bij zijn type paste (een veld
  erbij in een gedeeld type) bleef stil kapot: `undefined` waar een getal hoorde.
  Nu staat `tests` erin, met `allowJs` erbij omdat de tests `public/markdown.js`
  importeren. `public/` zelf wordt nog steeds niet gecontroleerd.
- **Certificaatcontrole uitzetten werkt procesbreed, niet per verzoek.** De
  fetch van Node kent geen `rejectUnauthorized`; de enige knop is
  `NODE_TLS_REJECT_UNAUTHORIZED`, en die geldt voor élke TLS-verbinding van het
  proces — ook die naar de modelserver. Er zit daarom geen knop meer voor in
  deze app. Heeft het script dat jouw inhoud ophaalt een intern certificaat te
  slikken, dan hoort die vlag daar te staan en niet hier.
- **`npm install <pkg>` heeft hier ooit de devDependencies gesloopt.** Wil je
  iets tijdelijks installeren voor een test, doe dat in een aparte map buiten
  het project.

**Het embed-endpoint heeft een eigen map.** `embedding/` bevat een Dockerfile
(Ollama met het model er al in) en een README over modelkeuze, downloaden en de
drie manieren om het te draaien. Die staat los van `OLLAMA.md`: dat gaat over
beide modellen samen en over de keuze van een chatmodel, dit alleen over de
vectorkant. Voeg je daar iets toe, houd het dan bij één van de twee — twee
plekken die hetzelfde beweren lopen uiteen.

## Wat nog niet geverifieerd is

- **De draaiende app is nu wél gezien.** Op 2026-09-08 met `npm start`, twee
  gepushte Jira-items, een echte vraag en headless Chrome: het homescherm, de
  verwijzingenlijst en het antwoord met `[1]` kloppen. Wat daarbij gemeten is:
  BM25 vindt `PHOPSPAC-124` als trefwoordtreffer 1, dus de sleutel overleeft het
  tekst-naar-HTML-pad; een tweede push van dezelfde items levert
  `0 opgeslagen, 2 overgeslagen` op, dus de `lastUpdated`-vergelijking werkt.
- **Wat nog níét in de draaiende app is gezien:** de pagina-modus (`?refs=` weg)
  met echte inhoud, en de bron-keuze met méér dan één bron.
- **De leeftijdsweging is niet gemeten.** `recencyBoost: 0.15` en
  `recencyHalfLifeDays: 180` zijn beredeneerd. Met twee items in de index valt
  er niets over te zeggen; dat kan pas met een echte Jira-export erin.
- **`embedding/Dockerfile` is nooit gebouwd.** De Docker-daemon draaide niet
  toen hij geschreven werd. Het patroon (`ollama serve &`, wachten tot hij
  antwoordt, dan `ollama pull`) is de gebruikelijke manier om een model in een
  image te bakken, maar behandel de eerste build als een test.
- **Pagina-modus met een reasoning-model** (bv. `gpt-oss:20b`): onbekend of de
  pagina lang leeg blijft tijdens het redeneren, en of harmony-markeringen in
  `message.content` lekken. `chatStream` leest alleen `message.content`.


## Review van 2026-09-10

- `src/app.ts` bouwt een testbare Fastify-app; `src/server.ts` doet processtart.
- `tests/review.mts` controleert HTTP-upload, metadata-hergebruik, scoped DELETE,
  migratie, bronselectie en onvolledige streams. Testdata staat uitsluitend in tmp.
- `maxTokens` telt volledig mee in het contextbudget; een te klein venster wordt
  geweigerd. De byte-gebaseerde tokenschatting blijft modelafhankelijk.
- Een stream zonder afsluitbericht of met `finish_reason: length` is onvolledig,
  geen succesvolle generatie en geen globale modelstoring.
- Vraag-embeddings delen een begrensde cache. Annulering stopt gedeeld werk pas
  als de laatste afnemer weg is. Wachtrijen begrenzen gelijktijdigheid en geven
  vragen voorrang op wachtende documentembeddings.
- `minVectorScore` filtert cosine vóór RRF; de standaard 0.35 is een startwaarde,
  geen universele calibratie. Gebruik `npm run evaluate` met eigen verwachtingen.


## Bulk-upload van 2026-09-11

- Het standalone script bundelt standaard 50 items, 1 MiB JSON, vier verzoeken
  tegelijk. Vier actieve batches plus één buffer; nooit alle inhoud vasthouden.
  Een timer verstuurt ook een gedeeltelijke batch terwijl het volgende bestand
  traag is. De bestaande FIFO-test moet dus blijven slagen.
- Het hele API-verzoek is beperkt tot `maxUploadBytes` en 1000 items. De API
  verwerkt maximaal `uploadItemConcurrency` items per actief verzoek; dezelfde
  `(source,id)` deelt nog steeds een lock met DELETE. Resultaten op ID koppelen,
  want afrondvolgorde is door parallel werk niet de invoervolgorde.
- `src/embed-batcher.ts` bundelt teksten over itemgrenzen, maximaal 32 teksten en
  128 KiB. Eén geannuleerde afnemer stopt geen gedeeld werk voor andere items.
  Eén 400/413/422-input wordt via gesplitste batches geïsoleerd.
- `input_hash` is een aparte, geversioneerde transportvingerafdruk, naast de
  bestaande inhoudshash. Alleen de server berekent de opgeslagen hash uit een
  echte upload. Checks zijn read-only en vergelijken ook URL, datum en model.
  Dit behoudt het zelfstandige script zonder een Markdown-renderer te kopiëren.
- Ongewijzigde chunks mogen vectoren hergebruiken binnen hetzelfde item/model,
  met titel en kopcontext als onderdeel van de sleutel. Force omzeilt dit.
- `npm run benchmark:upload -- 200` meet de echte script/API/SQLite-pipeline
  met een modelstub en tijdelijke data. Geen uitspraak over echte GPU-snelheid.

## Antwoordcontext van 2026-09-14

- Beide modi krijgen herkomst en `sourceUpdated` in elke passage. Nooit de
  uploaddatum als wijzigingsdatum presenteren; ontbrekend blijft onbekend.
- Recency blijft een herweging van retrievalkandidaten. Modelinstructies
  onderscheiden relevantie, inhoudelijke scope, ingangsdatum en bewerkingsdatum;
  bij onduidelijke conflicten beide kanten citeren, niet stil mengen.
- Alleen identieke tekst binnen dezelfde pagina en sectie wordt ontdubbeld,
  vóór top-K én bij contextselectie. Interne witruimte behouden (code/tabellen).
- Dezelfde passageformatter wordt gebruikt voor prompt en budgetberekening.
  Bronlabels, datums, JSON-escaping en berichtteksten tellen allemaal mee.
- De gebruiker wil een menselijke toon via algemene contextinstructies,
  geen vastgelegde titels of voorbeelden gekoppeld aan een specifiek onderwerp.
  Het model kiest zelf natuurlijke formuleringen bij de vraag en inhoud.
  De opening maakt het onderwerp duidelijk; de tekst blijft gericht en
  zakelijk, zonder minimumwoordenaantal.
  `tests/context.mts` toetst input en selectie; stijl en
  inhoud van echte modelantwoorden vragen daarnaast een eigen evaluatie.

## Contentgetrouwheid

- `pre` gaat nooit door `squash`: inspringing en significante spaties zijn inhoud.
  Codefragmenten krijgen afzonderlijke fences; samen bevatten ze exact dezelfde
  code, zonder overlap of trimming. Test dit tot in de opgeslagen chunks.
- Tabellen houden een begrensd raster bij voor rowspan én colspan. Rowspan=0
  eindigt bij de rijgroep; gekopieerde celtekst telt mee voor de uitvoerlimiet.

- Retrieval fuseert rangnummers van unieke passages. Bij te weinig unieke
  treffers verdubbelt het kandidaatbudget tot maximaal acht keer de startwaarde
  (plafond 4096, of de expliciet hogere startwaarde). Dit blijft een begrensde
  aanvulling, geen volledige scan op wijzigingsdatum.

- `scripts/upload.js` streamt beide leespassen, ook binnen één JSON-array. Het
  exacte totaal blijft behouden. Houd JSON-framing (strings/escapes/nesting) en
  JSON-validatie gescheiden; de tweede gebeurt per item met JSON.parse. Respecteer
  backpressure en sluit streams bij fouten of vroeg stoppen. Reguliere bestanden
  met syntaxfouten worden tijdens de telfase volledig afgekeurd; FIFO's nooit
  vooraf openen. Een afzonderlijk item heeft een limiet van 64 MiB invoer.
