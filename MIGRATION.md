# Migration af chat til k3s og Loft til Krog — plan

Status: 2026-12-02 · Navneskiftet og cutoveren fra Loft til Krog er gennemført.
Krog kører i `krog-test` og `krog-prod` med `letsencrypt-prod`, og prod er
pinnet til CI-SHA `b7de575ddc88…`. Loft-proddata blev kopieret før API-start,
og migration 0008 omdøbte tabellen til `kroge`. De gamle domæner fungerer som
kompatibilitetsaliaser. Gamle Loft-workloads er skaleret til 0, mens namespaces
og PVC’er er beholdt til rollback. Android-lydrouting for talende brugere er
fortsat åben.
Beslutningerne nedenfor er fra 2026-09-09, og historik-afsnittet er tilføjet
2026-09-11.

Dette dokument afløser den tidligere k3s-plan (2026-08-01) og er skrevet sammen
med beslutningen om at fokusere projektet: chat-appen blev **Loft**, og navnet
er senere ændret til **Krog** — WebRTC
link-rum (lyd, video og skærmdeling) med gæsteadgang, hvor man deler et link via
Matrix, XMPP eller mail. Modellen er "Plan B" fra den tidligere plan: rummet
lever videre efter at skaberen går, indtil den lukkes eller udløber, og URL'en
er adgangsnøglen.

Forudsætninger og platform-tilstand står i `../infra/MIGRATION.md` — vigtigst:

- Platformen (ingress-nginx, cert-manager, local-path-storage,
  secrets-encryption) er klar og bevist af hyfer og capture.
- **Den oprindelige chat-migrering havde ingen data at flytte.** Den gamle
  server blev slettet 2026-07-04, før clusteret blev bygget. Krog-cutover skal
  derimod bevare rækkerne i Lofts `lofts`-tabel.
- Etableret mønster (hyfer, capture): app-repoet ejer sine egne manifester i
  `k8s/`, images bygges i GitHub Actions og pushes til GHCR som public
  packages, secrets hentes fra `pass` og oprettes imperativt med
  `kubectl create secret`, TLS via annotation `cert-manager.io/cluster-issuer`
  (staging → verificér → prod).

## Beslutninger (taget 2026-09-09)

1. **Produkt:** kun Krog. Chat-rum, DM, filoverførsel, konti og IPFS fjernes
   fra den aktive sti i M1–M5 (git-historik bevares). Navn, domæne og image
   hedder `krog`.
2. **Gæsteadgang (Plan B):** ingen konti/JWT/email i MVP. Krog-URL'en
   (tilfældig UUID) er adgangsnøgle; deltageren vælger selv vist navn. Fase 2
   kan tilføje konti/ejerskab uden at ændre signalprotokollen.
3. **Frontend:** statisk nginx-image pr. miljø, `config.js` mountet som
   ConfigMap. IPFS/DNSLink og ADR-0008 udgår; ADR-draft 0027 erstatter dem.
4. **Domæner:** nyt skema, ét origin pr. miljø — `krog.test.gihc.online`
   (test) og senere `krog.gihc.online` (prod). Frontend, REST (`/v1`) og
   WebSocket deler host, så CORS/CSP-par-koblingen forsvinder. `ALLOWED_ORIGIN`
   bevares kun til lokal udvikling.
5. **coturn:** flyttet til platformen (2026-09-12) — WebRTC uden TURN fejler
   bag NAT, men der kan kun køre én coturn pr. node, så appen peger på
   `turn.gihc.online` i `~/projects/infra` (ADR 0003, namespace `coturn`,
   firewall TCP+UDP 3478 og UDP 49152–49200).
6. **Postgres:** én lille instans pr. miljø-namespace — kun `kroge`-tabellen
   (id, navn, created_at, last_active). Deltagere og signalering er
   in-memory → præcis 1 replica.
7. **Secrets:** `postgres-password` + `database-url` i `pass` → secret
   `krog-secrets`. `TURN_SECRET` er reelt offentlig (HMAC-baserede credentials
   med 24 t TTL) og ligger derfor i ConfigMap for test.
8. **CI:** GitHub Actions → `ghcr.io/gihc-org/krog` (+ `krog-web`), SHA-tags +
   latest, buildx med GHA-cache (Rust-build er langsom). `.woodpecker.yaml`
   udgår ved oprydning.

## Navngivning

| Rolle | Værdi |
|-------|-------|
| Produkt | Krog |
| Test-domæne | `krog.test.gihc.online` |
| Prod-domæne | `krog.gihc.online` |
| API-image | `ghcr.io/gihc-org/krog` |
| Web-image | `ghcr.io/gihc-org/krog-web` |
| Namespace (test) | `krog-test` |
| Manifester | `k8s/test/` og `k8s/prod/`, deployeret til `krog-test`/`krog-prod` |
| DNS-script | `scripts/create-dns-record.sh` |

## Navneskift fra Loft til Krog (2026-12-02)

- Krate, binær og backendmappe hedder `krog`; frontendfilen hedder `krog.html`.
- API’et bruger `/v1/kroge` og `/v1/ws/:krog_id`. Databasetabellen hedder
  `kroge`, og miljøvariablen hedder `KROG_TTL_HOURS`.
- Migration `0008_rename_lofts_to_kroge.sql` omdøber den eksisterende
  `lofts`-tabel og bevarer dermed rækker, ejer-nøgler og TTL-timestamps.
- `frontend/loft.html` er en kompatibilitetsredirect til `krog.html`, og
  frontendens localStorage-nøgler migreres fra `loft.*` til `krog.*`.
- K8s-manifesterne peger på `krog-test`/`krog-prod` og Krog-images. De er ikke
  længere kun forberedt: begge miljøer er deployeret, og ingresserne betjener
  også de gamle Loft-domæner.

## Historisk: sådan deployede vi før GHCR (Caddy + compose)

M4 er første gang projektet publicerer et image. Frem til da fandtes der intet
registry-led: `chat` havde `build: ./chat` i både `docker-compose.yml` og
`docker-compose.prod.yml`, og Ansible byggede image'et direkte på VPS'en.

Flowet (beskrevet i [runbooks/deploy.md](runbooks/deploy.md); miljø-varianterne
ligger i `ansible/deploy-test.yml` og `ansible/deploy-promote.yml`):

1. rsync af kildetræet til `/opt/chat/` — uden `.git`, `ansible/` og
   `chat/target`
2. `chat.caddy` skrevet ind i den delte platform-Caddy
   (`/opt/platform/caddy/conf.d/`) efterfulgt af `caddy reload` (ADR-0019)
3. `.env` renderet fra vault (`templates/env.j2`)
4. postgres startet alene, test-/beta-databaserne oprettet idempotent
5. `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
   --build` — tre services (`chat`, `chat-test`, `chat-beta`) bygget fra samme
   kilde og adskilt af env-variabler og databasenavn
6. frontenden uploadet med `ipfs add -r frontend/` i kubo-containeren → CID
7. `_dnslink.<miljø>`-TXT opdateret via Simply.com-API'et; hvert miljø havde
   sin egen `config.js` (`templates/{test-,beta-,}config.js.j2`) og dermed sit
   eget CID
8. smoke test via `docker exec … psql` (`POST /auth/token` m.fl.) og, ved
   promote, en ZAP-baseline

Konsekvenser for M4:

- **Rollback var kildekode:** `git checkout <commit>` og kør playbooken igen.
  Der fandtes ingen image-tags at rulle tilbage til; med GHCR bliver det
  `kubectl set image` på et SHA-tag.
- **Der var ingen aktiv CI.** Den eneste pipeline-definition var
  `.woodpecker.yaml` (commit `c2f1cf0`): `deploy-test` → `e2e` →
  `deploy-promote`, med secrets i Woodpecker-UI'et. Den kørte aldrig —
  Woodpecker-serveren skulle ligge på en Raspberry Pi og var "afventer fortsat
  hjemkomst" i referaterne 2026-05-17, -18 og -28 — og den lyttede på
  `branch: main`, mens repoets default branch er `trunk` (`origin/main`
  indeholder kun "Initial commit"). Deploy skete i praksis manuelt med
  `ansible-playbook … --ask-vault-pass` fra udviklermaskinen.
- **Frontenden var ikke et image:** den lå på IPFS bag DNSLink.
  `frontend/Dockerfile` (statisk nginx-image med `config.js` fra ConfigMap) er
  derfor en ny komponent i M2/M4, ikke en omskrivning af noget eksisterende.
- **TURN-reglerne er ikke nye:** `docker-compose.prod.yml` havde allerede
  coturn med porte 3478 (TCP+UDP) og 49152–49200/UDP; k3s-versionen flyttede
  containeren til et `hostNetwork`-pod, og instansen er siden flyttet videre til
  platformen (`turn.gihc.online`) med de samme firewall-regler.

## Trin-for-trin

0. **Dokumentation:** TODO.md + MIGRATION.md omskrevet, ADR 0027/0028
   accepteret og flyttet til `~/projects/adrs/`, `k8s/test`-skelet, GitHub
   Actions-workflow, DNS-script og frontend-Dockerfile.
1. **Backend (Krog-kerne):** migration `kroge`; `POST /v1/kroge`
   (rate-limited) og `GET /v1/kroge/:id`; WS `/v1/ws/:krog_id` med
   `join`/`leave`/`roster`/`signal`/`media-state`; `/healthz`; TTL-oprydning.
   Fjern auth-, room-, DM- og file-stier fra routeren i takt med at WS'eren er
   omskrevet. Dockerfile: non-root + read-only fs (CIS-punkter i TODO).
2. **Frontend (Krog-UI):** ny `krog.html` (opret/deltag via link, navn,
   mic/cam, skærmdeling, forlad) og `rtc.js` med mesh + perfect negotiation
   (refaktor af chat.html's ene 1:1-`RTCPeerConnection`). Genbrug ICE/TURN-
   logik og auto-reconnect. Invite: copy-link, `navigator.share`, QR.
3. **Tests + CI:** Playwright med tre kontekster (connected, skærmdeling,
   leave/rejoin, link fra frisk kontekst); cargo-tests for krog-registry og
   WS-signalering; workflow bygger begge images; GHCR-pakker gøres public.
4. **Deploy test:** DNS A-record (scriptet), secret `krog-secrets`, apply
   `k8s/test`, firewall-regler i infra/tofu, `letsencrypt-staging` → verificér
   → prod-issuer, smoke-test omskrevet til `kubectl exec` + gæste-krog-flow.
5. **Beta/prod:** kopiér manifester til `k8s/prod/` (realm/domæner skiftes),
   deploy, skift DNS til `krog.gihc.online`.
6. **Oprydning (gennemført 2026-09-16):** `docker-compose*.yml`, `ansible/`,
   `caddy/`, `.woodpecker.yaml`, kubo/DNSLink-rester og døde DNS-records
   (`api.gihc.online`, `chat.apps.gihc.online`, `beta.*`, `test.*`) er væk, og
   `chat/` hedder nu `krog/` (også krate/binær). `runbooks/` og `AGENTS.md` er
   opdateret, og ADR 0027/0028 er flyttet til `~/projects/adrs/`.

## Tekniske noter / gotchas

- **Workflows skal ligge på default branch:** Actions-fanen og
  `workflow_dispatch` læser kun `.github/workflows/` fra `trunk`. `push`-events
  bruger derimod workflow-filen fra den gren der pushes — og derfor virkede
  `branches: [trunk]` ikke fra feature-grenen. Konsekvensen er håndgribelig:
  indtil workflowet ligger på `trunk`, findes `ghcr.io/gihc-org/krog` og
  `krog-web` ikke, og `k8s/test/` kan ikke deployes.
- **coturn-binæren bærer file-capabilities:** `capabilities.drop: ["ALL"]`
  tømmer bounding-settet, og så nægter kernelen `execve` af `/usr/bin/turnserver`
  ("Operation not permitted") → crash-loop. Læg `NET_BIND_SERVICE` tilbage i
  bounding-settet (`add: ["NET_BIND_SERVICE"]`); med
  `allowPrivilegeEscalation: false` bliver den ikke givet videre til processen
  (CapEff=0). Verificeret 2026-09-11.
- **TURN er offentligt eksponeret:** firewall-reglerne (TCP+UDP 3478, UDP
  49152–49200) har været åbne mod `0.0.0.0/0` siden 2026-07-04. `TURN_SECRET`
  ligger i `config.js` og er dermed offentlig → alle kan udstede
  HMAC-credentials. Modvægten er platformens `--denied-peer-ip` for
  RFC1918/loopback/link-local/CGNAT og kvoter (`--max-bps`, `--bps-capacity`,
  `--user-quota`, `--total-quota`). Følg-op: udsted kortlivede credentials fra
  API'et i stedet.
- **WebSocket-timeouts:** ingress-nginx `proxy-read-timeout` /
  `proxy-send-timeout` = 3600 på `/v1/ws/...` — forbindelsen er langlivet.
  `proxy-body-size` udgår når filoverførsel fjernes.
- **Security headers:** globale basis-headers (nosniff, frame-deny,
  referrer-policy) sættes i `infra/tofu/platform.tf`. CSP og
  `Permissions-Policy` (kamera/mikrofon = self) sættes i app-laget — nginx-conf
  for web, Axum-layer for API — fordi ingress' `configuration-snippet` er slået
  fra som standard.
- **1 replica:** in-memory rums- og deltagertilstand gør flere replicas
  meningsløse.
  `Recreate`-strategi bruges ved deploy (postgres-PVC + korte nedtider).
  Rolling updates dropper WS-forbindelser — frontend auto-reconnect dækker det.
- **Databasemigrationer** kører embedded ved app-start (`sqlx::migrate!`) —
  ingen separat Job nødvendig.
- **Ingress-routing:** backend nester selv på `/v1`; frontend på `/`. Ingen
  path-rewrites. Link-preview/OG er fortsat et åbent punkt (se M2 i
  [TODO.md](TODO.md)): backend-rendret `/h/:id`-landing (anbefalet) eller
  generiske og-tags i web-nginx.
- **GHCR-pakker er private som standard** — gør dem public manuelt første
  gang, ellers skal der `imagePullSecrets` til.
- **Rollback:** deploy med SHA-tag; `kubectl set image deployment/krog-api
  krog-api=ghcr.io/gihc-org/krog:<forrige-sha>`.
- **DNS-resolveren på serveren er allerede rettet** (infra, Ansible) — nye
  records slår hurtigt igennem for cert-manager's self-check.

## Efter migrationen

- ~~Flyt accepterede ADR-drafts til `~/projects/adrs/`~~ — gjort 2026-09-16
  (`0027-loft-link-rooms.md` og `0028-loft-group-mesh.md`, markeret Accepted i
  ADR-repoets index; de skal eventuelt omdøbes i ADR-repoet ved cutover).
- ~~Omdøb `chat/`-kataloget til `krog/`~~ — gjort 2026-09-16 (mappe, krate,
  binær, CI, Dockerfile). Repoets navn (`ipfs-apps`) er stadig fra IPFS-tiden
  og kræver en ændring uden for repoet, hvis det skal skiftes.
- Skriv referat i `referater/` efter hver væsentlig session, som sædvanligt.
