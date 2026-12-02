// Krog — lokal udvikling.
// I k8s overskrives denne fil af ConfigMap'en krog-config (config.js), som
// peger på miljøets origin (fx https://krog.test.gihc.online).

// Kører backenden direkte med cargo run lytter den på 8080. Brug PORT=8081,
// hvis den lokale IPFS-gateway allerede holder 8080.
const API_URL = 'http://localhost:8080';
const WS_URL = 'ws://localhost:8080';

// TURN er valgfrit lokalt — med tom secret springes TURN over (STUN bruges).
// I prod sættes TURN_URL + TURN_SECRET af krog-config (se k8s/test).
const TURN_URL = '';
const TURN_SECRET = '';
