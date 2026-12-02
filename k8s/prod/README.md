# k8s/prod — Krog produktionsmiljø (forberedt)

Spejling af [k8s/test/](../test/README.md) for `krog.gihc.online` i namespace
`krog-prod`. **Ikke deployet endnu.** Det eksisterende Loft-prodmiljø på
`loft.gihc.online` kører fortsat CI-SHA'en `d082905…` og skal først afløses
efter en kontrolleret cutover. Trin-for-trin står i
[runbooks/krog-deploy.md](../../runbooks/krog-deploy.md) under "Prod-deploy".

Forskelle fra test:

| | test | prod |
|---|---|---|
| Host | `krog.test.gihc.online` | `krog.gihc.online` |
| Namespace | `krog-test` | `krog-prod` |
| TLS-secret | `krog-test-gihc-online-tls` | `krog-gihc-online-tls` |
| Image-tag | `:latest` (Always) | immutabelt SHA-tag (IfNotPresent) |

TURN er fælles for begge miljøer: begge `config.js` peger på
`turn:turn.gihc.online:3478?transport=udp` med platformens secret
(`pass turn/static-auth-secret`, ADR 0003 i `~/projects/infra`). Der er ingen
egen coturn i prod-manifesterne — én instans pr. node er hele pointen.

## Før deploy

1. Merge branchen, og lad CI bygge Krog-images.
2. Verificér at SHA'en i `deployment-api.yaml` og `deployment-web.yaml` findes
   som image-tag i CI (`curl -s
   https://ghcr.io/v2/gihc-org/krog/tags/list` med et anonymt token).
   Manifesterne er pinnet til `b7de575ddc88…`.
3. Opret DNS-recorden: `bash scripts/create-dns-record.sh krog`
   (`A krog.gihc.online` → 65.109.233.92).
4. Opret `krog-secrets` i `krog-prod` med en **egen** postgres-adgangskode
   (`pass insert krog/prod-postgres-password`; prod må ikke dele
   database-credentials med test).
5. `configmap.yaml` peger allerede på platformens TURN. Hvis platformens
   secret er roteret, skal `TURN_SECRET` opdateres her:
   `~/projects/infra/scripts/turn-config.sh --config-js`.
6. Kopiér eksisterende Loft-data efter proceduren i runbooken, før API'et
   starter mod den nye database.

## Status

| Trin | Status |
|---|---|
| Krog-manifester | Forberedt i repoet |
| Krog-images | Bygget af grøn CI-kørsel `46981071360` |
| Prod-image-pin | `b7de575ddc88…` |
| Krog-DNS og secret | Ikke oprettet |
| Krog-datakopi | Ikke gennemført |
| Cutover og verifikation | Ikke gennemført |

Det kørende Loft-prodmiljø er uændret. Rollback under cutover er at lade
`loft.gihc.online` og namespace `loft-prod` være aktive, indtil Krog er
verificeret.

## Apply

Samme rækkefølge som i [runbooks/krog-deploy.md](../../runbooks/krog-deploy.md):
namespace → secret → configmap → resten, og derefter cert
(staging → verificér → prod-issuer) og smoke-test:

```bash
bash scripts/smoke-test.sh https://krog.gihc.online --namespace krog-prod
```
