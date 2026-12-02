# k8s/prod — Krog produktionsmiljø

Spejling af [k8s/test/](../test/README.md) for `krog.gihc.online` i namespace
`krog-prod`. **Deployet 2026-12-02** og pinnet til CI-SHA'en
`b7de575ddc88…`. Loft-proddata blev kopieret før API-start, og
`loft.gihc.online` er nu et kompatibilitetsalias. Trin-for-trin står i
[runbooks/krog-deploy.md](../../runbooks/krog-deploy.md) under "Prod-deploy".

Forskelle fra test:

| | test | prod |
|---|---|---|
| Host | `krog.test.gihc.online` | `krog.gihc.online` |
| Legacy-alias | — | `loft.gihc.online` |
| Namespace | `krog-test` | `krog-prod` |
| TLS-secret | `krog-test-gihc-online-tls` | `krog-gihc-online-tls` |
| Image-tag | `:latest` (Always) | immutabelt SHA-tag (IfNotPresent) |

TURN er fælles for begge miljøer: begge `config.js` peger på
`turn:turn.gihc.online:3478?transport=udp` med platformens secret
(`pass turn/static-auth-secret`, ADR 0003 i `~/projects/infra`). Der er ingen
egen coturn i prod-manifesterne — én instans pr. node er hele pointen.

Prod-ingressen betjener også `loft.gihc.online` som kompatibilitetsalias.
Frontenden bruger `location.origin`, og `loft.html` redirecter til
`krog.html`, så gamle links bevarer krog-id og query-streng.

## Cutover-kontroller

1. Krog-images `b7de575ddc88…` er verificeret i GHCR.
2. Den oprindelige Loft-proddatabase havde én række og migration 0007.
3. Dumpet blev genskabt i `krog-postgres`; API-start kørte migration 0008.
4. `krog.gihc.online` og `loft.gihc.online` bruger samme ingress og
   `letsencrypt-prod`.
5. Gamle Loft-workloads er skaleret til 0 med bevarede PVC’er.

## Status

| Trin | Status |
|---|---|
| Krog-manifester | Deployeret |
| Krog-images | Bygget af grøn CI-kørsel `46981071360` |
| Prod-image-pin | `b7de575ddc88…` |
| Krog-DNS og secret | Oprettet |
| Krog-datakopi | 1 række bevaret; migration 0008 kørt |
| Certifikat | `letsencrypt-prod`, gyldigt til 2027-03-02 |
| Smoke-test | 19/19 på både Krog- og legacy-domænet |
| e2e | 12/12 i Chromium og Firefox, inklusive TURN |

Det gamle `loft-prod`-namespace og dets PVC er bevaret som rollback. Alle
`loft-*`-deployments i test og prod er skaleret til 0.

## Apply

Samme rækkefølge som i [runbooks/krog-deploy.md](../../runbooks/krog-deploy.md):
namespace → secret → configmap → resten, og derefter cert
(staging → verificér → prod-issuer) og smoke-test:

```bash
bash scripts/smoke-test.sh https://krog.gihc.online --namespace krog-prod
```
