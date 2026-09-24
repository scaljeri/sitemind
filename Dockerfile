# syntax=docker/dockerfile:1
#
# SiteMind ontvangt inhoud, hij haalt hem niet op.
#
# De app haalt zelf geen inhoud op. Wat erin staat komt binnen via
# `POST /api/upload/<bron>`, van een script op je laptop of uit een cronjob:
#
#   docker build -t sitemind .
#   docker run -p 4173:4173 \
#     -v sitemind-data:/data \
#     -e SITEMIND_CHAT_HOST=http://vllm:8000 \
#     -e SITEMIND_EMBED_HOST=http://ollama:11434 \
#     -e SITEMIND_ACCESS_TOKEN=… \
#     sitemind
#
# Drie dingen die je moet weten voordat je dit draait.
#
# 1. `/data` MOET een volume zijn. Er wordt geen index meer in het image
#    gebakken — dat kán ook niet, want de app kan zelf niets ophalen.
#    Zonder volume gooit elke herstart je index weg en moet alles opnieuw
#    gepusht worden. Het zijn drie bestanden: index.db, index.db-wal en
#    index.db-shm. Het pad staat bewust búiten /app en komt via
#    `SITEMIND_DB_PATH` binnen, niet via de config: in Kubernetes is dat één
#    volumeMount op /data in de deployment, zonder een eigen configbestand
#    de container in te hoeven brengen.
#
# 2. Zonder `SITEMIND_ACCESS_TOKEN` bestáán de upload-routes niet. Dat is met
#    opzet: dit is het enige schrijfpad, en het schrijft in de index die alle
#    bezoekers lezen. Er staat hier daarom géén lege standaardwaarde — dan zou
#    "vergeten te zetten" niet te onderscheiden zijn van "bewust uit".
#
# 3. Ook met een gevulde index moet *de vraag zelf* geëmbed worden voordat er
#    gezocht kan worden; die moet immers in dezelfde vectorruimte belanden als
#    de fragmenten. Wijs `SITEMIND_EMBED_HOST` dus naar een embed-endpoint.
#    Doe je dat niet, dan kan het nog steeds ("embed": null in de config), maar
#    dan valt zoeken terug op alleen trefwoorden en verlies je precies het
#    vermogen om een pagina te vinden waarvan de woorden niet in de vraag staan.
#    De app zegt dat bij het opstarten hardop.
#
# In Kubernetes: één replica op een ReadWriteOnce-PVC (SQLite met WAL verdraagt
# precies één schrijver; twee pods op één volume is geen schaalvergroting maar
# corruptie), en `fsGroup: 10001` zodat de sitemind-gebruiker in het volume mag
# schrijven.

# ---- 1. afhankelijkheden ----
# Inclusief devDependencies: `tsx` is nodig om te draaien, niet alleen om te
# bouwen. De code gebruikt TypeScript parameter properties, en Nodes eigen
# type-stripping ondersteunt die niet.
FROM node:26-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- 2. het draaiende image ----
FROM node:26-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Niet als root draaien: het image bevat een complete Node-toolchain, en de app
# voert modeluitvoer aan een browser.
RUN useradd --system --create-home --uid 10001 sitemind

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# Ook in het image: een cronjob in Kubernetes kan hiermee uploaden zonder een
# tweede image.
COPY scripts ./scripts
COPY public ./public
COPY skills ./skills
COPY sitemind.config.json ./

# Leeg, en van de sitemind-gebruiker. Mount hier je volume overheen; zonder
# volume leeft de index alleen zolang de container leeft.
RUN mkdir -p /data && chown -R sitemind:sitemind /app /data
VOLUME /data
ENV SITEMIND_DB_PATH=/data/index.db
USER sitemind

# Standaard naar buiten luisteren; 127.0.0.1 zou in een container alleen door de
# container zelf bereikbaar zijn en dat leest als "de app start niet".
ENV SITEMIND_HOST=0.0.0.0
EXPOSE 4173

# Toetst of de HTTP-server antwoordt, en bewust niet of de modelserver staat:
# `/api/status` geeft altijd HTTP 200 en zet `ollama.ok` in de *body*. Dat is
# hier het gewenste gedrag — een vLLM die even weg is mag geen restartlus
# veroorzaken.
# De poort uit de omgeving, niet hardgecodeerd: met `-e SITEMIND_PORT=8080`
# draaide de app prima terwijl de container permanent "unhealthy" bleef, en een
# compose-service met `depends_on: service_healthy` startte dan nooit op.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s \
  CMD node -e "const p=process.env.SITEMIND_PORT||4173;fetch('http://127.0.0.1:'+p+'/api/status').then(r=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))"

# Níét `npm start`. Gemeten met `docker stop`: npm eindigt op SIGTERM vóórdat het
# kindproces klaar is met afsluiten, waarna de container de rest doodt — de
# WAL bleef staan (index.db 4 KB, index.db-wal 119 KB, exit 1), en `--init`
# verandert daar niets aan (exit 143, zelfde WAL). Met tsx als PID 1 draait de
# SIGTERM-handler in server.ts wél af: één index.db, geen -wal/-shm, exit 0.
CMD ["node_modules/.bin/tsx", "src/server.ts"]
