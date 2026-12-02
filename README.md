# Krog

WebRTC link-rum — opret en krog, del linket over Matrix, XMPP eller mail, og
lad andre joine med lyd, video og skærmdeling. Ingen konti, ingen app-install:
linket er adgangsnøglen, og deltageren vælger selv et navn.

> Status: Krog er deployeret i både test og prod den 2. december 2026.
> `krog.test.gihc.online` og `krog.gihc.online` er de kanoniske domæner;
> `loft.test.gihc.online` og `loft.gihc.online` er kompatibilitetsaliaser, så
> gamle links bevarer krog-id og query-streng. Proddata blev kopieret, og
> migration 0008 omdøbte tabellen til `kroge`. M0–M5 blev gennemført under
> Loft-navnet. ADR 0027 og 0028 er accepteret i `~/projects/adrs/` og beholder
> deres oprindelige filnavne indtil ADR-repoet omdøbes. Tilbage er
> Android-lydrouting for **talende** brugere. Se [MIGRATION.md](MIGRATION.md),
> [TODO.md](TODO.md) og [runbooks/krog-deploy.md](runbooks/krog-deploy.md).

## Koncept

- **Plan B-modellen:** en krog lever videre efter at skaberen går, indtil den
  lukkes af ejeren eller udløber via TTL (default 168 timer uden aktivitet).
- **Gæsteadgang:** ingen brugerkonti, JWT, email eller CAPTCHA. Et krog-id
  (tilfældig UUID) er tilstrækkelig adgangsnøgle — del det kun med dem der skal
  ind.
- **Matrix/XMPP/mail er bare transport:** kroge deles som URL'er. Der er
  ingen protokol-integration i MVP; `navigator.share`, copy-link og QR dækker
  deling.
- **Minimal data:** databasen gemmer kun kroge (navn + tidsstempler).
  Deltagere og signalering lever i hukommelsen → præcis 1 replica.

## Arkitektur

```
Browser (krog.gihc.online — frontend + /v1 + WS på samme origin)
        │
        └── k3s ingress-nginx ──► krog-api (Axum, Rust) ──► PostgreSQL
                                  │        │
                                  │        └── (kroge-tabel, TTL-cleanup)
                                  └── turn.gihc.online (platformens delte coturn)
```

Media går direkte browser-til-browser (mesh); serveren relayer kun signaler og
ved aldrig, hvad der tales/ses. TURN bruges kun når direkte forbindelse fejler
bag NAT — og den instans er platformens (`turn.gihc.online`), ikke appens, fordi
der kun kan køre én coturn pr. node.

## Repo-struktur

```
frontend/            Statisk frontend (krog.html + rtc.js + audio-debug.html)
krog/                Rust/Axum-backend (Krog-kernen)
e2e/                 Playwright-tests (mod lokal backend eller deployet miljø)
k8s/test/            Manifester til test-miljø (krog-test)
k8s/prod/            Manifester til prod (krog-prod, pinnet SHA-tag)
scripts/             DNS-record, smoke-test og fremtidige driftsscripts
runbooks/            Drift, fejlfinding og deploy
MIGRATION.md         Migrerings- og refokeringsplan
TODO.md              Backlog (M0–M5)
```

Arkitekturbeslutninger ligger i det delte ADR-repo: `~/projects/adrs/`. ADR
0027 (link-rum/k3s) og 0028 (mesh) blev skrevet under Loft-navnet og har derfor
fortsat `loft` i filnavnene.

Caddy/compose-stakken (`ansible/`, `caddy/`, `docker-compose*.yml`,
`.woodpecker.yaml`) og IPFS/DNSLink-resterne blev fjernet i M5 — flowet dengang
er beskrevet i [MIGRATION.md](MIGRATION.md) under "Historisk: sådan deployede vi
før GHCR".

## API

| Metode | Sti | Beskrivelse |
|--------|-----|-------------|
| GET | `/healthz` | Liveness til k8s-probes |
| POST | `/v1/kroge` | Opret krog → `{ id, name, url }` (rate-limited) |
| GET | `/v1/kroge/:id` | Metadata (findes krogen?) — 404 hvis væk |
| DELETE | `/v1/kroge/:id` | Luk krogen permanent — kræver `X-Owner-Token` |
| WS | `/v1/ws/:krog_id` | WebSocket: join/roster/signalering |

Oprettelse:

```bash
curl -X POST https://<origin>/v1/kroge \
  -H 'Content-Type: application/json' \
  -d '{"name": "Morgenmøde"}'
# → {"id":"…","name":"Morgenmøde","url":"/krog.html?id=…","owner_token":"…"}
```

`owner_token` er kun til skaberen og gemmes i browseren (localStorage) — den
indgår aldrig i det link du deler, og GET lækker den ikke. Lukning:

```bash
curl -X DELETE https://<origin>/v1/kroge/<id> \
  -H 'X-Owner-Token: <owner_token>'
```

Aktivt forbundne klienter modtager `{"type":"closed"}` og vender tilbage til
lobbyen.

### WebSocket-protokol

Klienten forbinder til `/v1/ws/:krog_id` og sender `join` som første besked:

```json
{"type": "join", "name": "Alice"}
```

Serveren svarer med `roster` (fuld deltagerliste) og broadcastes `join`/
`leave` til krogen:

```json
{"type": "roster",
 "self": {"id": "…", "name": "Alice"},
 "participants": [{"id": "…", "name": "Alice"}]}
{"type": "join", "participant": {"id": "…", "name": "Alice"}}
{"type": "leave", "participant": {"id": "…", "name": "Alice"}}
```

WebRTC-signaler sendes med `to` (deltager-id). Serveren validerer modtageren
og sætter altid `from` selv — klienter kan ikke forfalske afsender:

```json
{"type": "signal", "to": "<deltager-id>", "signal": {"type": "offer", "sdp": "…"}}
```

Andre beskedtyper (fx `media-state` med `audio`/`video`/`screen`-flag) relayes
til krogen med server-stemplet `from`. Én deltager pr. WebSocket-forbindelse;
`roster` er kilden til sandheden (inkl. `self` så klienten kender sit eget id),
og klienter fjerner efterladte peers via `leave`.

## Lokal udvikling

Forudsætninger: Rust, en kørende PostgreSQL (fx via podman/docker).

```bash
# 1. PostgreSQL
podman run -d --name krog-dev-pg \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -p 5432:5432 \
  docker.io/library/postgres:16-alpine

# 2. Miljø (justér database-url hvis nødvendigt)
cp .env.example .env

# 3. Kør backend — migrationer kører automatisk ved start
cd krog
DATABASE_URL=postgres://postgres:postgres@localhost:5432 PORT=8081 cargo run
```

Backenden lytter på `0.0.0.0:$PORT` — brug **8081** lokalt, fordi en kørende
IPFS-daemon (kubo) har sin gateway på `127.0.0.1:8080` som standard og dermed
holder porten. `frontend/config.js` skal pege på samme port
(`http://localhost:8081` og `ws://localhost:8081`); peger den på 8080, rammer
browseren IPFS-gatewayen i stedet for API'et og får 404/400.

## Test

```bash
# Enhedstests (ingen database)
cd krog && cargo test --lib

# Integrationstests (kræver PostgreSQL-superuser uden databasenavn)
cd krog && DATABASE_URL=postgres://postgres:postgres@localhost:5432 cargo test

# E2e (kræver kørende backend)
cd e2e && TEST_API_URL=http://localhost:8081 npx playwright test

# E2e i Firefox (kræver `npx playwright install firefox` én gang; CI kører kun
# Chromium). Brugeren kører Firefox på alle enheder, så den holdes ved lige.
cd e2e && npm run test:test:firefox

# Smoke-test af et deployet miljø (REST + WebSocket + DB-rækken væk)
./scripts/smoke-test.sh https://krog.test.gihc.online --namespace krog-test

# TURN-relay mod et deployet miljø (relay-only ICE gennem platformens coturn)
cd e2e && TURN_URL="$(~/projects/infra/scripts/turn-config.sh --url)" \
  TURN_SECRET="$(pass turn/static-auth-secret)" \
  BASE_URL=https://krog.test.gihc.online npx playwright test tests/turn.spec.ts
```

`#[sqlx::test]` opretter en midlertidig database pr. test og dropper den igen.

### Lyd-routing på telefoner

Åbent fund fra accepttesten 2026-09-12: WebRTC-lyden gik ud af telefonens
højttaler i stedet for Bluetooth-earpluggene (podcast/medieafspilning går fint
i earpluggene). `frontend/audio-debug.html` er diagnostikværktøjet til sagen —
åbn det på telefonen (fx `https://krog.test.gihc.online/audio-debug.html`). Siden
laver sin egen `RTCPeerConnection`-loopback, så fjernlyden går gennem samme sti
som i Krog, og den kan: liste enheder, spille en tone (med/uden videospor),
slukke/frigive mikrofonen, skifte output-enhed via `setSinkId` og skrive en
JSON-rapport til copy/paste. Planen og de verificerede desktop-fund står i
[TODO.md](TODO.md#lyd-routing-på-telefoner-fundet-2026-09-12).

Krog har selv en "Lyd ud"-vælger i værktøjslinjen; den vises kun når browseren
både har `HTMLMediaElement.setSinkId` og eksponerer mindst én `audiooutput`-enhed
(desktop-Firefox viser dem først efter mikrofon-tilladelse, Android typisk slet
ikke). Valget gemmes i `localStorage` under `krog.sinkId`.

På Android, hvor der ikke findes noget output-vælger-API (se TODO), er
mekanismen i stedet adfærd: **"Sluk mikrofon" frigiver capture helt**
(`track.stop()` og sporet fjernes fra peer-forbindelserne), fordi Android holder
audio-mode i kommunikationstilstand så længe et mikrofon-spor er aktivt. Målingen
bag står i [TODO.md](TODO.md#telefon-måling-2026-09-13-android-15-firefox-155).

Af samme grund **starter mikrofonen ikke ved join** ("join muted"): et aktivt
capture flytter hele telefonens medierute til opkaldsprofil — også for andre
apps (en podcast bliver tavs) — og fjernlyden ender i telefonens højttaler.
Mikrofonen tændes med **🎙 Tænd mikrofon**, og et tryk på **Sluk mikrofon**
frigiver sporet igen, hvorefter lyden er tilbage i earpluggene. Mens man taler,
vælger Android stadig kommunikationsruten; det er en platformsegenskab, ikke
noget frontenden kan omgå (Firefox sætter ikke Bluetooth-headsettet som
communication device). Frontenden advarer derfor på Android, når mikrofonen
tændes. Afbøderinger og detaljerne står i
[TODO.md](TODO.md#kendt-begrænsning-talende-brugere-på-android-bekræftet-2026-09-13).

```bash
# Kun diagnostik-tests (ingen backend nødvendig)
cd e2e && npx playwright test tests/audio-debug.spec.ts
cd e2e && PW_FIREFOX=1 npx playwright test tests/audio-debug.spec.ts --project=firefox
```

### Manuel test på én maskine

Krog er bygget til at testes med to vinduer på samme maskine, men der er to
fælder:

- **Feedback:** to vinduer med højttalere + mikrofon i samme rum skaber en
  lydsløjfe (konstant summen/hylen), uanset hvor god mikrofonen er. Brug
  headset som input (eller helt luk højttalerne af) under testen. Headset som
  input og højttalere som output fungerer fint.
- **Forskellige deltagere:** vinduer i samme browser-profil deler localStorage
  (navn, ejer-nøgle, tilladelser). Åbn vindue 2 i et inkognitovindue eller en
  anden browser, så I kan optræde som to forskellige deltagere.

Den støj- og tilladelsesfri test kommer fra Playwright-e2e med falske medier —
se `e2e/`.

## Deploy (k3s)

Planen står i [MIGRATION.md](MIGRATION.md). Kort fortalt:

- Domæner: `krog.test.gihc.online` (test), `krog.gihc.online` (prod) — ét
  origin pr. miljø, så CORS/CSP-par-koblingen udgår.
- Images: `ghcr.io/gihc-org/krog` (API) og `ghcr.io/gihc-org/krog-web`
  (frontend), bygget af GitHub Actions med SHA-tags.
- Manifester: [k8s/test/](k8s/test/README.md) — namespace `krog-test`, postgres
  + PVC, api/web og ingress med WS-timeouts. `loft.test.gihc.online` er et
  kompatibilitetsalias. TURN ligger i platformen (`~/projects/infra`, namespace
  `coturn`).
- Prod-manifester: [k8s/prod/](k8s/prod/README.md) — deployeret til namespace
  `krog-prod` og pinnet til CI-SHA `b7de575ddc88…`. `loft.gihc.online` er et
  kompatibilitetsalias på samme ingress.
- Trin-for-trin: [runbooks/krog-deploy.md](runbooks/krog-deploy.md) — DNS,
  secret, apply, cert (staging → prod), smoke-test, rollback.
- Secrets: `pass` → `kubectl create secret krog-secrets` (ingen hemmeligheder
  i git). `TURN_SECRET` kommer fra platformens `pass turn/static-auth-secret`
  (reelt offentlig, HMAC-baserede credentials) og rendres ind i `config.js`.
- Historisk: indtil M4 blev image'et bygget på selve VPS'en af
  `docker compose … up -d --build` (intet registry) og frontenden lagt på
  IPFS bag DNSLink. M4 er derfor første gang der bygges og publiceres images i
  CI — se "Historisk: sådan deployede vi før GHCR" i
  [MIGRATION.md](MIGRATION.md).

## Sikkerhed og GDPR

- Ingen konti/emails → ingen persondata i databasen; deltagernavne findes kun i
  hukommelsen under sessionen.
- Rate limiting på krog-oprettelse (tower_governor, XFF-baseret).
- Containerhærdning: API kører non-root (uid 10001) med read-only rootfs;
  platformens coturn kører som `nobody` med read-only rootfs, `no_new_privs` og
  kun `NET_BIND_SERVICE` i bounding-settet.
- TURN er eksponeret mod internettet, og `TURN_SECRET` er offentlig (den ligger
  i frontendens `config.js`). Modvægten er platformens `--denied-peer-ip` for
  RFC1918/loopback/link-local/CGNAT og kvoter pr. session og i alt.
- Signal-beskeder gemmes aldrig; mediestrømme er P2P og DTLS-krypterede.

## Roadmap

Se [TODO.md](TODO.md):

- **M1 (færdig under Loft):** backend — rumsdata, WS-protokol, /healthz, TTL,
  non-root image
- **M2 (færdig under Loft):** frontend — `loft.html` + `rtc.js`-mesh,
  deling/invite
- **M3 (færdig under Loft):** Playwright-e2e + CI
- **M4 (færdig under Loft):** k3s-deploy af testmiljø — inkl. accepteret relay-sti mod
  platformens delte TURN (`turn.gihc.online`)
- **Prod (færdig 2026-09-16 under Loft):** `loft.gihc.online` kørte `d082905…` — apply,
  cert (staging → verificér → `letsencrypt-prod`), smoke-test 19/19 og e2e
  (Chromium 9 passed / 2 skipped uden `TURN_URL`; Firefox og TURN-kørslerne
  11/11)
- **M5 (færdig 2026-09-16 under Loft):** compose-/ansible-/caddy-/IPFS-rester
  slettet, `chat/` omdøbt til `loft/`, runbooks/`AGENTS.md` opdateret, og ADR
  0027/0028 flyttet til `~/projects/adrs/`
- **Krog-rebrand (færdig):** krate, binær, frontend, API-ruter, tabeller,
  images og k3s-navne bruger Krog.
- **Krog-cutover (færdig 2026-12-02):** test og prod er deployeret med
  `letsencrypt-prod`, proddata er bevaret, og begge gamle domæner fungerer som
  aliaser. Gamle Loft-workloads er stoppet, men PVC’er og namespaces er
  beholdt til rollback.
- **Åbent:** lyd-routing for **talende** brugere på Android — lyttere er dækket
  af "join muted" og capture-frigivelse, mens en talende bruger får modpartens
  lyd i telefonens højttaler. Se
  [TODO.md](TODO.md#kendt-begrænsning-talende-brugere-på-android-bekræftet-2026-09-13).
