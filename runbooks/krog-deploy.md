# Deploy og drift af Krog

Runbook for `krog.test.gihc.online` på k3s-clusteret. Manifesterne ligger i
[k8s/test/](../k8s/test/README.md) og deployes manuelt — app-repoet ejer dem,
platformen (ingress-nginx, cert-manager, local-path, firewall) ejes af
`~/projects/infra`.

Status: Krog er deployeret i test og prod den 2. december 2026. Begge miljøer
bruger `letsencrypt-prod`, prod er pinnet til `b7de575ddc88…`, og
`loft.test`/`loft` er kompatibilitetsaliaser.

Trin 1–3 kræver adgang uden for dette repo (VPS, `pass`, `infra/tofu`). Spørg
brugeren før de køres.

## Cutover og dataflytning

1. Merge rebrand-branchen, og lad CI bygge `ghcr.io/gihc-org/krog{,-web}`.
2. Verificér det immutable SHA-tag i `k8s/prod/deployment-api.yaml` og
   `deployment-web.yaml`. Rebrand-deployet er pinnet til `b7de575ddc88…`.
3. Test den fulde kæde i `krog-test`, før prod oprettes.
4. Bevar Loft-proddata ved at tage et dump, mens gamle `loft-api` er stoppet:

   ```bash
   kubectl -n loft-prod scale deploy/loft-api --replicas=0
   kubectl -n loft-prod exec deploy/loft-postgres -- \
     pg_dump -U loft -d loftdb -Fc > /tmp/loft-before-krog.dump
   ```

5. Opret kun Postgres-delen af Krog først:

   ```bash
   kubectl apply -f k8s/prod/namespace.yaml
   kubectl apply -f k8s/prod/configmap.yaml
   kubectl apply -f k8s/prod/pvc-postgres.yaml
   kubectl apply -f k8s/prod/deployment-postgres.yaml
   kubectl apply -f k8s/prod/service-postgres.yaml
   kubectl -n krog-prod rollout status deploy/krog-postgres --timeout=180s
   ```

6. Genskab dumpet i den nye database. `_sqlx_migrations` følger med indtil
   version 0007, så Krog-API'ets opstart kører `0008_rename_lofts_to_kroge.sql`
   og omdøber tabellen uden at miste rækker:

   ```bash
   kubectl -n krog-prod exec -i deploy/krog-postgres -- \
     pg_restore -U krog -d krogdb --clean --if-exists --no-owner --no-privileges \
     < /tmp/loft-before-krog.dump
   ```

7. Apply resten af `k8s/prod/`, og verificér Krog på det nye domæne, mens det
   gamle Loft-miljø stadig er tilgængeligt som rollback.
8. Krog-ingressen betjener også `loft.gihc.online` som alias, så gamle links
   bevarer krog-id og query-streng. De gamle Loft-workloads kan derefter
   nedskaleres eller beholdes som midlertidig rollback.

Testmiljøet kan oprettes uden datakopi. Ved gennemført cutover 2026-12-02 var
smoke-test og e2e grønne på `krog.gihc.online`, og begge legacy-domæner bestod
efterfølgende. Hvis Krog senere skal rulles tilbage, startes Loft igen med
`kubectl -n loft-prod scale deploy/loft-api deploy/loft-web deploy/loft-postgres
--replicas=1`, og det gamle ingress genskabes fra backup.

## 0. Forudsætninger

```bash
# kubeconfig peger på 127.0.0.1:6443 — API'et er ikke eksponeret offentligt,
# så SSH-tunnelen skal være åben (samme mønster som hyfer/capture).
ssh -L 6443:localhost:6443 -N -f root@65.109.233.92
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/gihc.yml}"
kubectl get nodes
```

Images skal være bygget af `.github/workflows/build.yml` (push til `trunk`) og
GHCR-pakkerne gjort public første gang — ellers kræver pod'erne
`imagePullSecrets`:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  https://ghcr.io/v2/gihc-org/krog/tags/list          # 401 = privat pakke
curl -sS -o /dev/null -w '%{http_code}\n' \
  https://ghcr.io/v2/gihc-org/krog-web/tags/list
```

Deploy med et SHA-tag i stedet for `latest` giver rollback-mulighed (se
afsnittet Rollback).

## 1. DNS

```bash
bash scripts/create-dns-record.sh                  # idempotent, bruger pass simply/*
dig +short krog.test.gihc.online                   # → 65.109.233.92
```

Scriptet opretter `A krog.test` hos Simply.com. TTL er 3600, og serverens
resolver er allerede rettet, så cert-manager's self-check slår hurtigt igennem.

## 2. TURN (platformens delte tjeneste)

Appen har **ingen egen coturn** længere. TURN er en delt platform-tjeneste i
`~/projects/infra` (namespace `coturn`, ADR 0003): der kan kun køre én coturn på
noden, fordi to instanser binder begge 3478 via `SO_REUSEPORT` og derefter
fordeler trafikken tilfældigt.

Det betyder for deployet her:

- `config.js` peger på `turn:turn.gihc.online:3478?transport=udp`.
- `TURN_SECRET` skal være identisk med platformens
  `pass turn/static-auth-secret`. Render linjerne med

  ```bash
  ~/projects/infra/scripts/turn-config.sh --config-js
  ```

- Firewall-portene (TCP+UDP 3478, UDP 49152–49200) ejes af platformen og står
  allerede åbne i `platform-firewall` — der er ingen "åbn"-kommando her.
- Misbrugsbeskyttelsen (kvoter og `--denied-peer-ip`) ligger i platformens
  `k8s/coturn/`-manifest. `TURN_SECRET` er reelt offentlig (den udleveres til
  browseren), så kvoterne er modvægten — de skal hæves i infra, hvis krogene
  vokser (hver peer-forbindelse i meshen bruger én allocation).
- Platformen verificeres app-uafhængigt med `~/projects/infra/scripts/check-turn.sh`.

## 3. Secret `krog-secrets`

```bash
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/gihc.yml}"
kubectl apply -f k8s/test/namespace.yaml

# Engang: gem postgres-adgangskoden i pass (samme mønster som capture).
# Brug et URI-sikkert alfabet — koden indlejres i DATABASE_URL nedenfor
# (se "Kendte faldgruber").
PG_PASS="$(openssl rand -hex 24)"
printf '%s' "$PG_PASS" | pass insert -m krog/postgres-password

# Idempotent oprettelse (kubectl create secret er ikke idempotent alene).
kubectl -n krog-test create secret generic krog-secrets \
  --from-literal=postgres-password="$PG_PASS" \
  --from-literal="database-url=postgres://krog:${PG_PASS}@postgres:5432/krogdb" \
  --dry-run=client -o yaml | kubectl apply -f -
```

Ved senere deploys hentes koden fra `pass` i stedet:

```bash
PG_PASS="$(pass krog/postgres-password)"
```

## 4. Apply manifesterne

```bash
kubectl apply -f k8s/test/configmap.yaml
kubectl apply -f k8s/test/
kubectl -n krog-test rollout status deploy/krog-postgres --timeout=180s
kubectl -n krog-test rollout status deploy/krog-api --timeout=180s
kubectl -n krog-test rollout status deploy/krog-web --timeout=180s
kubectl -n krog-test get pods,svc,ingress
```

`krog-postgres` bruger `Recreate` (PVC), og API'et kører med én replica fordi
deltagere og rums-kanaler er in-memory — rolling updates ville droppe
WebSocket-forbindelser. TURN-pod'en er flyttet til platformen (se trin 2).

Migrationer kører automatisk i API'et ved start (`sqlx::migrate!`), så der er
ingen separat Job.

## 5. Cert: staging → verificér → prod

Manifesterne starter med `cert-manager.io/cluster-issuer: letsencrypt-staging`
for ikke at ramme Let's Encrypts produktions-rate-limits.

```bash
kubectl -n krog-test wait --for=condition=Ready \
  certificate/krog-test-gihc-online-tls --timeout=300s

# Staging-certet er ikke betroet af browseren → -k
curl -sk -o /dev/null -w '%{http_code}\n' https://krog.test.gihc.online/healthz

# Skift til prod-issueren (samme secret-navn → cert-manager re-issuer).
kubectl -n krog-test annotate ingress krog --overwrite \
  cert-manager.io/cluster-issuer=letsencrypt-prod
kubectl -n krog-test wait --for=condition=Ready \
  certificate/krog-test-gihc-online-tls --timeout=300s

# Verificér at kæden er betroet (ssl_verify_result 0)
curl -sS -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' \
  https://krog.test.gihc.online/healthz
```

Hvis certifikatet ikke bliver re-issued efter annotationsskiftet:

```bash
kubectl -n krog-test delete certificate krog-test-gihc-online-tls   # genskabes af ingress-shim
```

## 6. Verifikation

```bash
# Gæste-krog-flowet (REST + WebSocket + luk med ejer-nøgle + DB-række væk)
bash scripts/smoke-test.sh https://krog.test.gihc.online --namespace krog-test

# Playwright mod det deployede miljø (rigtige MediaStreams, falske enheder)
cd e2e && npm run test:test

# Samme suite i Firefox (kræver `npx playwright install firefox` én gang)
cd e2e && npm run test:test:firefox

# TURN-relay (relay-only ICE, to browser-kontekster gennem platformens coturn)
cd e2e && TURN_URL="$(~/projects/infra/scripts/turn-config.sh --url)" \
  TURN_SECRET="$(pass turn/static-auth-secret)" \
  BASE_URL=https://krog.test.gihc.online npx playwright test tests/turn.spec.ts
```

`scripts/smoke-ws.py` forbinder to WebSocket-gæster og tjekker roster,
`join`/`leave`, `media-state` og at signaler til ukendte deltagere droppes.

TURN-testen er den eneste der beviser at relayeren virker (STUN-only-tests
forbinder direkte og rører aldrig coturn). Begge peers tvinges til
`iceTransportPolicy: 'relay'`, og testen fejler hvis kandidaterne ikke er af
typen `relay`, eller hvis data ikke kommer begge veje. Den skal køres fra en
maskine med DNS- og UDP-adgang — i CI springes den over.

`tests/turn.spec.ts` har desuden en test der bruger den **deployede sides egen**
`config.js` (via `krog.html`s `buildIceServers()`) og kræver en relay-kandidat.
De øvrige krog-tests stubber `config.js` med tom TURN, så uden den ville en
forkert `TURN_URL` i `configmap.yaml` først vise sig for en rigtig bruger.

## 7. Rollback

```bash
kubectl -n krog-test set image deploy/krog-api \
  krog-api=ghcr.io/gihc-org/krog:<forrige-sha>
kubectl -n krog-test rollout status deploy/krog-api
```

`Recreate`-strategien betyder et kort afbrudt forløb; frontendens
auto-reconnect dækker WebSocket-nedbruddet.

## 8. Nedtagning / oprydning

```bash
kubectl delete namespace krog-test      # sletter PVC, cert og ingress med
```

DNS-recorden og `pass`-nøglen skal ryddes manuelt (henholdsvis Simply.com og
`pass rm krog/postgres-password`). Det hører til M5-oprydningen sammen med de
gamle chat-records.

## Kendte faldgruber

- **`GET /healthz` ligger på API'et**, ikke på web-frontenden — ingressen har
  en eksplicit `/healthz`-rute (ellers svarer nginx-frontenden 404).
- **TURN_SECRET i ConfigMap'en** er reelt offentlig (HMAC-credentials) og er
  rendret fra platformens `pass turn/static-auth-secret` — hold den i sync med
  [k8s/test/configmap.yaml](../k8s/test/configmap.yaml) via
  `~/projects/infra/scripts/turn-config.sh --config-js`, hvis den roteres.
- **`frontend/config.js` overskrives** i k8s af ConfigMap'en — ændringer i
  repo-filen påvirker kun lokal udvikling.
- **`TEST_API_URL` uden `/v1`** i e2e; `BASE_URL` peger på frontenden.
- **DNS-cache efter ny A-record:** din lokale resolver kan have NXDOMAIN-cachet
  navnet (systemd-resolved gør det i SOA-minimum-TTL). Tøm med
  `sudo resolvectl flush-caches`, eller brug `--resolve` — smoke-testen
  understøtter `--resolve host:port:ip`, og `smoke-ws.py` har
  `--connect-ip`/`--sni` til samme formål.
- **Browserens ICE-stak bruger ikke `--host-resolver-rules`** til TURN/STUN:
  kan din maskine ikke slå værtsnavnet op, så kør relay-testen med TURN på IP
  (`turn:65.109.233.92:3478?transport=udp`).
- **Ingress-logs**: krog-id'et er adgangsnøglen, så del aldrig fulde URL'er
  med `id=`-parameteren i fejlrapporter.

- **Postgres-adgangskoden skal være URI-sikker.** Den bruges både som
  `POSTGRES_PASSWORD` og indlejret i
  `database-url=postgres://krog:<kode>@postgres:5432/krogdb`, så tegnene
  `/ ? # % @ :` og mellemrum skal percent-encodes — eller undgås helt.
  `openssl rand -base64 24` rammer `/` med ca. 1/3 sandsynlighed og brækker
  dermed URL'en, så brug `openssl rand -hex 24` (kun `0-9a-f`). Vil du have
  symboler med (fx fra `pwgen -y`), skal koden percent-encodes før den lægges
  i `database-url`. Postgres selv har ingen begrænsning på tegnene; grænsen
  ligger i URI'en, shell-quotingen og `kubectl --from-literal`.

## Prod-deploy (`krog.gihc.online`)

Samme kæde som test (trin 0–8), men i namespace `krog-prod` og med egne
secrets. Manifesterne ligger klar i [k8s/prod/](../k8s/prod/README.md) og
deployes **først efter** at testmiljøet er accepteret i hånden.

Status: **gennemført 2026-12-02**. Rækkefølgen var namespace og Postgres →
datakopi → resten af `k8s/prod/` → rollouts → cert (staging → verificér →
`letsencrypt-prod`) → smoke-test → e2e. Resultaterne står i
[k8s/prod/README.md](../k8s/prod/README.md#status).

Forskelle fra test:

```bash
# 1. DNS — samme script, andet record-navn
bash scripts/create-dns-record.sh krog          # → krog.gihc.online

# 2. Eget postgres-password (må ikke deles med test)
PROD_PG_PASS="$(openssl rand -hex 24)"
printf '%s' "$PROD_PG_PASS" | pass insert -m krog/prod-postgres-password
kubectl apply -f k8s/prod/namespace.yaml
kubectl -n krog-prod create secret generic krog-secrets \
  --from-literal=postgres-password="$PROD_PG_PASS" \
  --from-literal="database-url=postgres://krog:${PROD_PG_PASS}@postgres:5432/krogdb" \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. Apply (configmap'en har prod-realm og et rigtigt TURN-secret)
kubectl apply -f k8s/prod/configmap.yaml
kubectl apply -f k8s/prod/deployment-api.yaml
kubectl apply -f k8s/prod/deployment-web.yaml
kubectl apply -f k8s/prod/ingress.yaml
kubectl apply -f k8s/prod/service-api.yaml
kubectl apply -f k8s/prod/service-web.yaml

# 4. Cert: staging → verificér → prod-issuer (som trin 5, men i krog-prod)
kubectl -n krog-prod annotate ingress krog --overwrite \
  cert-manager.io/cluster-issuer=letsencrypt-prod
```

**Images er pinnet på SHA-tag** i `k8s/prod/deployment-api.yaml` og
`deployment-web.yaml` (ikke `:latest`), så prod ikke skifter under fødderne og
rollback er `kubectl set image` til det forrige tag. Ved promote: erstat SHA'en
i begge filer med det tag CI har bygget på `trunk`, og `kubectl apply -f
k8s/prod/` (eller `kubectl -n krog-prod set image`).

Verifikation:

```bash
bash scripts/smoke-test.sh https://krog.gihc.online --namespace krog-prod
cd e2e && npm run test:beta      # sætter BASE_URL/TEST_API_URL til prod
# TURN-relay mod prod (samme test som test — TURN er platformens, ikke appens):
cd e2e && TURN_URL="$(~/projects/infra/scripts/turn-config.sh --url)" \
  TURN_SECRET="$(pass turn/static-auth-secret)" \
  BASE_URL=https://krog.gihc.online npx playwright test tests/turn.spec.ts
```

**TURN-secretet** er platformens (`pass turn/static-auth-secret`) og står kun i
`config.js` i `k8s/prod/configmap.yaml`. Roterer du det i `infra`, hentes de nye
linjer og web-frontenden genstartes — coturn kører i platformen, ikke her:

```bash
~/projects/infra/scripts/turn-config.sh --config-js
kubectl apply -f k8s/prod/configmap.yaml
kubectl -n krog-prod rollout restart deploy/krog-web
```

Rydder man testmiljøet senere, er det `kubectl delete namespace krog-test` plus
DNS-recorden og `pass rm krog/postgres-password` — se trin 8.
