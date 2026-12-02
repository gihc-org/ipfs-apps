# Runbooks

Driftsopgaver og fejlfindingsprocedurer for ipfs-apps (nu Krog).

Modsat ADR'er (som dokumenterer *hvorfor*) dokumenterer runbooks *hvordan*.

> **Status (2026-12-02):** Repoet bruger Krog-navnet, men de kørende miljøer er
> stadig Loft. Krog-manifesterne er forberedt og må først anvendes efter merge,
> CI-build og den dokumenterede datakopiering. Brug
> [krog-deploy.md](krog-deploy.md) til cutover og drift.

> **Infrastruktur-afhængighed:** platformen (ingress-nginx, cert-manager,
> local-path, firewall) ejes af `~/projects/infra`, ikke af dette projekt — se
> `infra/README.md` for opsætning og drift af platform-laget.

| Runbook | Indhold |
|---------|---------|
| [krog-deploy.md](krog-deploy.md) | Deploy af Krog til k3s — test og prod (DNS, secret, apply, cert, rollback) |
| [smoke-test.md](smoke-test.md) | Gæste-krog-flowet ende-til-ende, fejlfinding |
| [webrtc-debugging.md](webrtc-debugging.md) | WebRTC — forbindelsesproblemer, STUN/TURN, lokal test |
