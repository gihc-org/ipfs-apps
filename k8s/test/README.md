# k8s/test — Krog testmiljø

Manifester til `krog.test.gihc.online` (namespace `krog-test`). Deployeres
manuelt efter [runbooks/krog-deploy.md](../../runbooks/krog-deploy.md) —
trinnene uden for repoet (DNS, secret, SSH-tunnel) kræver brugerens adgang.
Manifesterne er deployeret, og ingressen betjener også
`loft.test.gihc.online` som kompatibilitetsalias.

| | test |
|---|---|
| Host | `krog.test.gihc.online` |
| Legacy-alias | `loft.test.gihc.online` |
| Namespace | `krog-test` |
| TLS | `letsencrypt-prod`, gyldig til 2027-03-02 |

```
namespace.yaml          krog-test
configmap.yaml          krog-config: config.js pr. miljø (TURN peger på platformen)
deployment-postgres.yaml + pvc + service
deployment-api.yaml     1 replica (in-memory deltagertilstand), read-only rootfs, uid 10001
deployment-web.yaml     nginx + config.js mountet fra ConfigMap
ingress.yaml            /healthz + /v1 → api, / → web, WS-timeouts 3600
```

## Opret secret

```bash
kubectl create secret generic krog-secrets -n krog-test \
  --from-literal=postgres-password="$(pass krog/postgres-password)" \
  --from-literal=database-url="postgres://krog:$(pass krog/postgres-password)@postgres:5432/krogdb"
```

Juster `pass`-stien til den konvention der bruges i infra-projektet.

## Apply

```bash
kubectl apply -f namespace.yaml
kubectl apply -f configmap.yaml
kubectl apply -f .
```

## Noter

- `/healthz` ligger i API'et (ikke i frontenden) og har sin egen ingress-rute,
  så smoke-test og uptime-checks kan nå den udefra.
- **TURN er platformens:** coturn kører ikke længere i dette namespace. Der kan
  kun være én coturn på noden (to instanser deler 3478 via `SO_REUSEPORT`), så
  den ligger i `infra` som namespace `coturn` med `turn.gihc.online` som navn —
  se `docs/adr/0003-delt-turn-platform.md` og `k8s/coturn/README.md` der.
  `config.js` her peger på den, og `TURN_SECRET` rendres fra platformens
  `pass turn/static-auth-secret` (`~/projects/infra/scripts/turn-config.sh
  --config-js`) — hold de to kopier i sync ved rotation.
- **Test af koblingen:** `e2e/tests/turn.spec.ts` har to tests — én med
  credentials fra miljøet (relay-only ICE mellem to klienter) og én der bruger
  den deployede sides egen `config.js` og kræver en relay-kandidat. Den sidste
  fanger en forkert `TURN_URL` i `configmap.yaml`, som de øvrige tests ikke ser,
  fordi de stubber `config.js`.
- Hærdningen, kvoterne (`--user-quota=8` pr. credential ≈ 8 deltagere i et mesh,
  `--total-quota` = 40 i alt) og `--denied-peer-ip`-filtrene er flyttet med til
  platformen og tunes der, ikke her.
- GHCR-pakkerne `ghcr.io/gihc-org/krog` og `krog-web` oprettes af Actions
  efter merge. Kontrollér at de er public, før pod'erne skal hente dem.
- Firewall-portene til TURN (TCP+UDP 3478, UDP 49152–49200) ejes af platformen
  og er allerede åbne i `platform-firewall`.
- Skift issuer til `letsencrypt-prod`, når certifikatet er verificeret.
- Sikkerheds-headers: globale basis-headers sættes i `infra/tofu/platform.tf`;
  CSP/Permissions-Policy sættes i app-laget (nginx-conf/Axum), ikke som
  ingress-snippet.
