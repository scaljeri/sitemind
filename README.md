# SiteMind

> Give your static site a mind.

SiteMind ontvangt documenten via een upload-API, indexeert ze in SQLite en
beantwoordt vragen met bronvermelding. De app haalt zelf geen websites of exports
op. Een eigen exporter levert de inhoud aan, bijvoorbeeld uit Jira, Confluence,
een statische site of een notitieverzameling.

```text
exporter → upload → extractie → fragmenten → embeddings → SQLite
vraag → vraag-embedding → trefwoorden + vectoren → context → model → antwoord
```

De modellen draaien op Ollama of een OpenAI-compatibele modelserver. Inhoud gaat
naar de geconfigureerde modelendpoints; gebruik lokale endpoints als de inhoud
op je eigen machine moet blijven.

## Starten

Node 24 of nieuwer is vereist.

```bash
npm ci
ollama serve
ollama pull bge-m3
ollama pull mistral-small:24b
```

Zet `SITEMIND_ACCESS_TOKEN` in je omgeving of in `.env` en start de app:

```bash
npm start
# http://127.0.0.1:4173
```

Zonder token bestaan de upload- en verwijderroutes niet. De zoekroutes blijven
beschikbaar. De server blijft bereikbaar wanneer de modelserver nog niet klaar
is en probeert de verbinding opnieuw. Er begint geen automatische crawl.

De voorbeeldconfig bevat de bron `astro-docs`. Maak een JSON-export en upload die:

```bash
node scripts/upload.js --source astro-docs ./export
```

Een bestand bevat één item of een array van items:

```json
{
  "id": "plugins",
  "url": "https://example.test/plugins",
  "title": "Plugins configureren",
  "lastUpdated": "2026-09-10T12:00:00Z",
  "format": "markdown",
  "body": "## Configuratie\n\nVoeg de plugin toe aan de configuratie en herstart de toepassing."
}
```

Zie [docs/README.md](docs/README.md) voor het itemformaat en voorbeelden per
bronsysteem, en [embedding/README.md](embedding/README.md) voor het embed-endpoint.

## Grote imports

Het uploadscript stuurt standaard maximaal **50 items per verzoek**, met **vier
verzoeken tegelijk** en een streefgrens van **1 MiB JSON per batch**. Het leest
bestanden en JSON-arrays item voor item en bewaart maximaal vier actieve batches
plus één uploadbuffer. Een groot arraybestand hoeft niet volledig in geheugen.
Eén afzonderlijk item mag maximaal 64 MiB JSON-invoer bevatten; grotere items
worden lokaal afgekeurd, waarna de volgende items doorgaan. De limiet van de
app kan lager zijn.

```bash
node scripts/upload.js --source astro-docs ./export --batch-size 50 --concurrency 4
```

- `--batch-bytes`: bovengrens voor batches; één groter item gaat apart.
  De server meldt zijn eigen limiet bij het aanmelden. Bij HTTP 413 splitst het
  script een batch verder; een individueel te groot item wordt als fout gemeld.
- `--timeout`: deadline per verzoek, standaard 120 seconden. De app werkt door
  nadat de client opgeeft en commit per item; het script vraagt na een timeout
  via de vingerafdrukcheck welke items er wél staan en telt die als `skipped`.
  Voor lange documenten kun je de batch verkleinen of de deadline verhogen.
- `--concurrency`: zonder deze vlag is het aantal embed-slots van de app
  (`server.embedConcurrency`) het plafond. Meer verzoeken tegelijk dan slots
  leveren geen doorvoer op, alleen wachttijd binnen de deadline.
- Ctrl+C breekt de lopende verzoeken af, verstuurt niets nieuws meer en drukt
  de samenvatting tot dan af (exitcode 130). Dezelfde opdracht opnieuw draaien
  hervat: wat er staat wordt overgeslagen.
- Twee items met verschillende `id` maar dezelfde `url` worden allebei
  opgeslagen, als twee pagina's. Het script telt ze in de slotregel; controleer
  dan de export.
- HTTP 429 en 5xx worden begrensd herkanst. `Retry-After` wordt gerespecteerd tot
  maximaal 60 seconden per pauze, met een kleine willekeurige spreiding.
- Bij herhalen vergelijkt het script eerst fingerprints en verstuurt alleen
  gewijzigde documenten. `--no-check` zet die optimalisatie uit; `--force`
  slaat zowel de check als vectorhergebruik over. Een lege bron krijgt direct
  documenten. Een oudere app zonder deze mogelijkheid krijgt gewone uploads.
- De voortgang staat op vaste terminalregels: een balk met percentage en
  `(afgehandeld out of totaal)`, daaronder skipped/failed/updated/new en vervolgens
  items/seconde en ETA. Het slot toont verzoeken, bytes, retries en servertijden;
  gelijktijdig werk overlapt en die tijden zijn dus niet optelbaar tot looptijd.

Vooraf telt een zichtbare telfase het aantal items, inclusief items binnen
JSON-arrays. Daarbij worden maximaal vier bestanden tegelijk gestreamd en wordt
ieder item na het tellen losgelaten. Dat vraagt een extra leesronde, zodat de upload een exact totaal kan
tonen. Gebruik een ongewijzigde export tijdens de run; bij gewijzigde bestanden
wordt de teller gecorrigeerd. Streams/FIFO's worden niet vooraf gelezen: hun
totaal blijft `?` totdat ze gelezen zijn.

Ongeldige reguliere JSON-bestanden worden tijdens tellen ontdekt en vóór het
uploaden afgekeurd. Wijzigt een bestand daarna, of komt er een fout in een FIFO,
dan kunnen eerdere items al verwerkt zijn: een bestand is geen transactie.

```text
[#########---------------------------] 25% (5000 out of 20000)
Skipped:   120   Failed:     3   Updated:    77   New:  4800
8.2 items/s   ETA: ~1830s
```

De balk telt afgehandelde items, inclusief fouten. Afgekeurde invoer telt mee
onder `Failed`; een onleesbaar of ongeldig JSON-bestand telt als één fout.
Losse itemregels verschijnen alleen met `--verbose`, boven de voortgang.
Foutdetails staan ook aan het einde. Bij omgeleide output komen periodieke
momentopnamen zonder terminalcodes; `--quiet` toont alleen het eindresultaat.

De app bundelt embedding-input van meerdere items, begrensd op aantal en bytes.
Bij een kleine wijziging blijven vectoren van identieke chunks binnen hetzelfde
item en model bruikbaar. Titel en kopcontext tellen mee. Opslag blijft atomair
per item, en gelijktijdige wijzigingen aan dezelfde `(source, id)` blijven
achter elkaar uitgevoerd worden. SQLite-statements worden hergebruikt.

Bestaande databases krijgen automatisch een `input_hash`-kolom. De eerste
herhaalde import vult die bij via gewone uploads, met behoud van bestaande
embeddings voor gelijke inhoud; latere runs kunnen alleen fingerprints sturen.

Meet de uploadpipeline met tijdelijke data en een gesimuleerde modelserver:

```bash
npm run benchmark:upload -- 200
```

Dit vergelijkt de huidige code met één item/verzoek en één gelijktijdig verzoek
met de bulkdefaults en een herhaalde import. De stub wacht 25 ms per
embedding-verzoek; elk upload-/checkverzoek krijgt 20 ms extra vertraging. Een
meting met 200 één-chunk-items gaf 11,81 s serieel, 0,41 s voor de bulkimport
(8 embedding-verzoeken in plaats van 200), en 0,12 s bij herhalen. Dit toont
pipeline-overhead; de winst met een echt model hangt af van hardware, tekstlengte
en batchcapaciteit. De benchmark opent nooit de eigen index.

## Identiteit, bijwerken en verwijderen

**Een item wordt geïdentificeerd door `(source, id)`.** Die combinatie bij een
volgende upload werkt hetzelfde item bij. Een andere bron of ID is een ander
item, ook wanneer de URL hetzelfde is. URL is metadata en de bestemming van een
bronverwijzing; hij bepaalt niet welk item overschreven wordt.

De app bewaart een hash van inhoud, titel en formaat. Gelijke inhoud wordt
overgeslagen. Verandert alleen de URL of `lastUpdated`, dan wordt de metadata
bijgewerkt met behoud van de bestaande embeddings. Andere inhoud of een ander
embeddingmodel wordt opnieuw geïndexeerd. `--force` verwerkt ook gelijke inhoud.
De API meldt dubbele ID's binnen hetzelfde verzoek; het uploadscript controleert
ID's gedurende de hele import. Verschillende ID's mogen dezelfde URL hebben.
Records zonder inhoudshash worden eenmalig verwerkt, ook bij een gelijke datum.

Een weggelaten item in een upload wordt niet verwijderd: de API weet niet of
je een volledige export of één losse wijziging aanbiedt. Verwijder een verdwenen
item daarom expliciet:

```bash
curl -X DELETE \
  -H "Authorization: Bearer $SITEMIND_ACCESS_TOKEN" \
  http://127.0.0.1:4173/api/upload/astro-docs/plugins
```

De reactie bevat `status: "deleted"` of `"not_found"`. Herhalen is veilig; de
andere bronnen en items blijven staan. URL-encodeer source en ID als padsegment.
Een upload zonder bruikbare tekst meldt `failed` en bewaart de bestaande pagina.
Verwijderen gebeurt expliciet via DELETE.

Om ongecontroleerde expansie te voorkomen accepteert extractie maximaal 256
kolommen, 10.000 rijen, 100.000 uitgeklapte cellen (inclusief de Markdown-
scheidingsrij) en 2 miljoen tekens per tabel. Het hele document mag maximaal
8 miljoen geëxtraheerde tekens bevatten. Een overschrijding meldt `failed` met
de reden; splits het item dan op. Andere items in de batch worden wel verwerkt.

Een hele bron uit `sources[]` verwijderen ruimt zijn inhoud bij de volgende
serverstart op. Houd source-ID's daarom stabiel. Een titel mag wel veranderen.

Bestaande databases met globaal unieke URL's worden bij het openen atomair
omgezet. Pagina-ID's, fragmenten, embeddings en metadata blijven behouden. Een
nog oudere database met de kolom `site` vraagt om opnieuw aanleveren onder de
expliciete source-ID's.

## Configuratie

`sitemind.config.json` bevat de configuratie. Een ander bestand kies je met
`SITEMIND_CONFIG=./andere-config.json npm start`.

```json
{
  "title": "SiteMind",
  "subtitle": "Je site denkt met je mee",
  "sources": [{ "id": "astro-docs", "title": "Astro documentatie" }],
  "chat": {
    "host": "http://127.0.0.1:11434",
    "model": "mistral-small:24b",
    "protocol": "auto",
    "temperature": 0.2,
    "numCtx": 8192,
    "maxTokens": 1500,
    "startupTimeoutMs": 30000,
    "keepAlive": "10m",
    "warmup": true,
    "foldSystemPrompt": false
  },
  "embed": {
    "host": "http://127.0.0.1:11434",
    "model": "bge-m3",
    "protocol": "auto",
    "keepAlive": "10m"
  },
  "chunk": { "targetChars": 1400, "overlapChars": 200, "minChars": 120 },
  "search": {
    "candidates": 60,
    "topK": 8,
    "minScore": 0,
    "minVectorScore": 0.35,
    "recencyBoost": 0.15,
    "recencyHalfLifeDays": 180
  },
  "server": {
    "port": 4173,
    "host": "127.0.0.1",
    "maxUploadBytes": 8388608,
    "questionConcurrency": 2,
    "uploadConcurrency": 4,
    "uploadItemConcurrency": 8,
    "embedConcurrency": 2,
    "embedBatchSize": 32,
    "embedBatchBytes": 131072,
    "maxQueuedRequests": 16
  },
  "answerLanguage": "auto",
  "dbPath": "data/index.db"
}
```

- `protocol`: `auto`, `ollama` of `openai`. Een lege modelnaam wordt ontdekt.
- `embed: null`: uploaden en zoeken zonder vectoren, uitsluitend via FTS5.
  Zonder FTS5 én zonder embeddingprovider is zoeken niet beschikbaar.
- `numCtx`: contextvenster. Voor een OpenAI-compatibele server moet dit
  overeenkomen met zijn ingestelde venster. `maxTokens` wordt volledig
  gereserveerd vóór contextselectie. De tokenschatting gebruikt UTF-8-bytes en
  een veiligheidsmarge; de exacte tokenizer blijft modelafhankelijk.
- `minVectorScore`: cosine-ondergrens vóór RRF, van 0 tot 1. De standaard 0.35
  is een startwaarde, geen voor elk model gekalibreerde zekerheid. Trefwoordmatches
  blijven zelfstandig geldig. Stel de grens af op eigen evaluatievragen.
- `minScore`: ondergrens ná RRF, vóór leeftijdsweging; dit is geen cosine-score.
  Bij gelijke gewichten is het maximum circa 0.033 voor twee zoekmethoden.
- `recencyBoost`: invloed van ouderdom, van 0 tot 1; 0 schakelt deze uit.
  Items zonder datum wegen neutraal.
- `maxUploadBytes`: bovengrens voor het hele HTTP-uploadverzoek, standaard 8 MiB.
- `questionConcurrency` en `uploadConcurrency`: maximaal actief werk per
  categorie. Wijzigingen aan hetzelfde item worden altijd geserialiseerd.
- `uploadItemConcurrency`: maximaal actieve items per uploadverzoek (standaard 8).
  Met vier actieve verzoeken kunnen dus maximaal 32 items tegelijk verwerkt worden.
- `embedBatchSize` en `embedBatchBytes`: maximaal 32 teksten en 128 KiB UTF-8-tekst
  per documentembedding-verzoek. Eén grotere tekst gaat alleen; een model dat een
  batch weigert met 400/413/422 wordt met kleinere batches opnieuw geprobeerd.
- `embedConcurrency`: gedeelde capaciteit voor vraag- en documentembeddings.
  Wachtende vragen krijgen voorrang op wachtende documentbatches.
- `maxQueuedRequests`: maximaal wachtende verzoeken per wachtrij. Een volle
  wachtrij geeft HTTP 429, of een fout-event bij een al geopende SSE-stream.

Omgevingsvariabelen: `SITEMIND_CHAT_HOST`, `SITEMIND_CHAT_MODEL`,
`SITEMIND_EMBED_HOST`, `SITEMIND_EMBED_MODEL`, `SITEMIND_HOST`, `SITEMIND_PORT`,
`SITEMIND_DB_PATH` (wint van `dbPath` in de config),
`SITEMIND_ACCESS_TOKEN` en `SITEMIND_CONFIG`. De specifieke hostvariabelen winnen
van de terugval op `OLLAMA_HOST`. Zie ook [.env.example](.env.example).

## Antwoorden en bronkeuze

`?q=…` toont een gegenereerde HTML-pagina. `?q=…&refs=true` toont Markdown met
bronverwijzingen. Beide modi behouden `?sources=a,b` en `?lang=nl`. De interface
spreekt Nederlands, Engels, Duits, Frans en Spaans. De gekozen taal stuurt ook
het antwoordmodel.

De HTML wordt met een allowlist gesaneerd. De opmaaktaal staat in
[skills/page-render.md](skills/page-render.md), [public/page.css](public/page.css)
en [public/sanitize.js](public/sanitize.js). Houd die drie gelijk bij wijzigingen.
De prompttekst wordt bij een gewijzigde bestandsdatum opnieuw ingelezen.

Een stream zonder afsluitbericht of met een tokenlimiet wordt als onvolledig
gemeld. Al ontvangen tekst blijft leesbaar; die wordt niet als geslaagd antwoord
gepresenteerd. Het sluiten van een verbinding annuleert wachtend werk en
modelverzoeken. Bij gedeelde vraag-embeddings stopt het modelverzoek zodra de
laatste geïnteresseerde bezoeker vertrekt.

## Performance en zoekkwaliteit meten

Het antwoordmodel krijgt per passage de paginatitel, sectie, bron, URL en echte
wijzigingsdatum uit `lastUpdated`. De uploaddatum telt niet als inhoudelijke
wijziging. Ontbrekende datums blijven expliciet onbekend. Recentheid weegt al
mee in de zoekranking via `recencyBoost` (standaard 0.15) en
`recencyHalfLifeDays` (180); deze waarden zijn geen kalibratie voor elke dataset.

Beide antwoordmodi krijgen dezelfde instructies voor inhoud en toon: de vraag
gericht beantwoorden, bij vergelijkbare inhoud recentere informatie verkiezen,
maar rekening houden met doelgroep, versie, status en ingangsdatum. Conflicten
moeten zichtbaar blijven met verwijzingen naar beide pagina's. Een recente
bewerking bewijst op zichzelf niet dat een oude regel vervallen is.

Identieke passages binnen dezelfde pagina en sectie nemen geen extra
resultaatplek in. De bronmetadata telt volledig mee in het geschatte
contextbudget. Alleen daadwerkelijk meegegeven passages verschijnen als bron.
Algemene stijlinstructies sturen op een natuurlijke, menselijke en zakelijke
toon. Titels en formuleringen volgen uit de vraag en inhoud; er zijn geen vaste
titels of onderwerpgebonden antwoordformules. De opening maakt het onderwerp
en antwoord duidelijk. Er is geen minimumlengte die opvultekst nodig maakt.
Dit zijn modelinstructies; toets de daadwerkelijke antwoorden ook met eigen
vragen en verwachte bronpagina's. De regressietests bewaken ranking,
metadataoverdracht, ontdubbeling en contextbudget, niet vrije modeluitvoer.

SQLite-retrieval en vectorzoeken draaien in een aparte worker. Vectoren worden
per pagina gecachet; een upload herlaadt alleen de gewijzigde pagina. Het
bronfilter wordt vóór het laden toegepast. `search.vectorCacheMiB` begrenst de
cache tot standaard 512 MiB; 0 schakelt caching uit. De minst recent gebruikte
pagina's wijken wanneer de cache vol is. Pagina's groter dan 8 MiB aan vectoren
worden in begrensde blokken gelezen. Annulering wordt ook tijdens laden getoetst.
De cache reageert op wijzigingen van een ander app-proces via duurzame
wijzigingsmarkeringen. Afstandsgrenzen slaan blokken over die de top-K zeker
niet kunnen verbeteren; de zoekuitkomst blijft exact. Bij weinig onderscheid
tussen blokken blijft een volledige scan nodig.

De ruwe vectormatrices gebruiken `fragmenten × dimensies × 4` bytes; de cachegrens
telt ook chunk-ID-arrays mee. Tijdelijke leesbuffers, metadata en SQLite vallen
buiten deze grens. Vraag-embeddings hebben een LRU-cache van maximaal
256 vragen en vijf minuten; identieke gelijktijdige vragen delen dat werk.
De browser tekent maximaal tien keer per seconde de groeiende tekst opnieuw.

```bash
npm run benchmark
npm run benchmark -- 100000
```

De benchmark maakt uitsluitend tijdelijke synthetische databases. Hij meet
koude/warme vectorzoekacties, zoeken na een upload en de vertraging van een timer
op de hoofdthread terwijl de worker zoekt. Embedding- en generatietijd zijn
niet inbegrepen.

Maak voor echte zoekkwaliteit een eigen bestand met verwachte bron-URL's:

```json
[
  { "question": "Hoe configureer ik plugins?", "expectedUrls": ["https://example.test/plugins"] },
  { "question": "Wat kost een vlucht naar Mars?", "expectedUrls": [] }
]
```

Een lege lijst betekent dat er geen antwoord in de index staat. Met `sources`
kun je de bronselectie per evaluatievraag vastleggen. Zie
[tests/fixtures/relevance.json](tests/fixtures/relevance.json) voor een voorbeeld;
pas de inhoud en verwachtingen aan je eigen index aan.

```bash
npm run evaluate -- ./vragen.json http://127.0.0.1:4173
```

De evaluator rapporteert recall binnen de ingestelde top-K, correct afwijzen
van onbeantwoordbare vragen en gemiddelde retrievaltijd. Vergelijk verschillende
`minVectorScore`-waarden op dezelfde vragen, inclusief parafrases en exacte codes.
De scoregrens bewijst niet dat elke zin van het model door de bronnen wordt gedekt.

## Endpoints

| Endpoint | Functie |
| --- | --- |
| `GET /api/config` | Publieke configuratie en bronnen |
| `GET /api/status` | Indexomvang en modelverbinding |
| `GET /api/stats` | Statistieken per bron |
| `GET /api/search?q=…` | Retrieval met bronnen en rankings |
| `GET /api/ask?q=…` | SSE: `mode`, `sources`, `token`, gevolgd door `done` of `error` |
| `POST /api/ollama/reconnect` | Modelverbinding opnieuw controleren |
| `GET /api/upload` | Token controleren en bronnen opvragen; Bearer-token vereist |
| `POST /api/upload/:source` | Eén item of een array ontvangen; Bearer-token vereist |
| `POST /api/upload/:source/check` | Fingerprints vergelijken zonder documenten te uploaden; Bearer-token vereist |
| `DELETE /api/upload/:source/:id` | Eén item expliciet verwijderen; Bearer-token vereist |

## Tests en bestanden

```bash
npm run typecheck
npm test
```

De tests gebruiken tijdelijke databases en lokale modelstubs. Er is geen draaiend
Ollama-model nodig. De HTTP-integratietests controleren ook uploadbeslissingen,
metadata-updates, verwijderingen, migratiebehoud en onvolledige antwoorden.

`src/server.ts` start het proces; `src/app.ts` bouwt de testbare Fastify-app.
`src/ingest.ts` beslist over hergebruik en updates. `src/store.ts` beheert SQLite,
`src/search-worker*` de worker en `src/search.ts` de ranking.

## Docker en back-ups

```bash
docker build -t sitemind .
docker run -p 4173:4173 -v sitemind-data:/data \
  -e SITEMIND_CHAT_HOST=http://modelserver:11434 \
  -e SITEMIND_EMBED_HOST=http://modelserver:11434 \
  -e SITEMIND_ACCESS_TOKEN sitemind
```

De container luistert standaard op `0.0.0.0`. Gebruik een persistent volume voor
`/data` (het image zet `SITEMIND_DB_PATH=/data/index.db`); de index zit niet in het image. In Kubernetes is dat één `volumeMount` op `/data` met `fsGroup: 10001`; `k8s/deployment.yaml` is een compleet voorbeeld (Secret, PVC, Deployment met `Recreate`, ClusterIP-Service) met de redenen erbij. De healthcheck controleert de
HTTP-server, zodat een modelstoring geen container-restartlus veroorzaakt.

SQLite gebruikt WAL. Voor een eenvoudige consistente back-up: stop de app en
kopieer daarna de volledige datamap. Losse kopieën van een actieve database en
zijn WAL-bestanden op verschillende tijdstippen zijn geen consistente snapshot.
Gebruik voor online back-ups SQLite's backup-functionaliteit. Houd een back-up
beschikbaar vóór een database-migratie of wijziging van source-ID's.
