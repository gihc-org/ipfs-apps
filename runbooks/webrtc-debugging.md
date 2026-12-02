# WebRTC-fejlfinding

Loft bruger mesh: hver deltager har én `RTCPeerConnection` til hver af de andre
deltagere. Serveren videresender kun signalering over WebSocket og ser aldrig
lyd, video eller skærmindhold.

## Signaleringsflow

```text
Alice                    loft-api (WS)                  Bob
  │── join ─────────────────▶│                           │
  │◀─ roster ────────────────│◀──────────────── join ────│
  │── signal(to=Bob) ────────▶│── signal(from=Alice) ────▶│
  │◀─ signal(from=Bob) ───────│◀─ signal(to=Alice) ───────│
  └──────────── direkte medieforbindelse via ICE ────────┘
```

Åbn DevTools → Network → WS → `/v1/ws/<loft-id>` → Messages. Kontrollér at
`join`, `roster`, `signal` og relevante `media-state`-beskeder udveksles.
Serveren sætter `from` og dropper signaler til ukendte deltagere.

## Forbindelsen bliver aldrig etableret

1. Kontrollér i WS-fanen, at begge sider sender og modtager `signal` med
   `offer`, `answer` og `ice-candidate`.
2. Kontrollér browserkonsollen for `NotAllowedError`,
   `InvalidStateError` eller SDP-fejl.
3. Kontrollér `pc.connectionState` og `pc.iceConnectionState` i DevTools.
4. Hvis ICE bliver ved med at være `checking`, eller alle valgte
   kandidatpar fejler, så kontrollér STUN/TURN-konfigurationen i
   `frontend/config.js`. I k8s overskrives filen af ConfigMap'et.

TURN-relay testes med:

```bash
cd e2e
TURN_URL="$(~/projects/infra/scripts/turn-config.sh --url)" \
TURN_SECRET="$(pass turn/static-auth-secret)" \
BASE_URL=https://loft.test.gihc.online \
npx playwright test tests/turn.spec.ts
```

## En deltager eller et mediespor forsvinder

- `connectionState === "disconnected"` er normalt midlertidigt. Ryd ikke
  `srcObject`, og luk ikke forbindelsen på dette tidspunkt.
- `connectionState === "failed"` er permanent. Luk peer-forbindelsen, og
  etabler den igen via signalering.
- Et WebSocket-reconnect giver et nyt deltager-id. Klienten skal genopbygge
  peer-forbindelserne ud fra den nye `roster`.
- Ved skjult eller sort video: kontrollér `ontrack`, `srcObject` og om der
  stadig er en aktiv sender i `pc.getSenders()`.

## Lokal test med to deltagere

1. Start backenden på port 8081 og åbn `frontend/loft.html` i en browser.
2. Opret et loft i fane 1.
3. Åbn det delte link i et inkognitovindue eller en anden browserprofil.
4. Join med et andet navn, og tænd først mikrofonen eksplicit. Loft starter
   altid muted.
5. Test lyd, video og skærmdeling fra begge sider.

Brug headset under lydtesten for at undgå akustisk feedback.

## Backend-validering

- `join` skal sendes som første brugbare besked og accepteres kun én gang pr.
  WebSocket-forbindelse.
- `signal.to` skal pege på en kendt deltager; ukendte modtagere droppes.
- `from` sættes af serveren og kan ikke forfalskes af klienten.
- `media-state` og ukendte meddelelser relayes kun til joinede deltagere.
- Ingen signaler eller mediadata gemmes i databasen.
