import { expect, test, Browser, Page } from '@playwright/test';
import { mockConfig, uniqueName } from './helpers';

async function newParticipant(browser: Browser) {
  // Firefox understøtter ikke Playwrights permission-grant; der auto-grantes i
  // stedet via firefoxUserPrefs i playwright.config.ts.
  const permissions =
    browser.browserType().name() === 'firefox' ? {} : { permissions: ['microphone', 'camera'] };
  const ctx = await browser.newContext(permissions);
  const page = await ctx.newPage();
  await mockConfig(page);
  return { ctx, page };
}

// Mikrofonen starter ikke ved join (capture flytter telefonens lydrute til
// opkaldsprofil), og en peer-forbindelse etableres først når nogen deler medier
// — testene tænder den derfor eksplicit.
async function startMic(page: Page) {
  await page.click('#micBtn');
  await expect(page.locator('#micBtn')).toHaveText('Sluk mikrofon');
}

async function createKrog(page: Page, name: string): Promise<string> {
  await page.goto('/krog.html');
  await page.fill('#nameInput', name);
  await page.click('#createBtn');
  await expect(page.locator('#room')).toBeVisible({ timeout: 10000 });
  const id = new URL(page.url()).searchParams.get('id');
  expect(id).toBeTruthy();
  return id!;
}

async function joinKrog(page: Page, name: string, id: string) {
  await page.goto(`/krog.html?id=${id}`);
  await page.fill('#nameInput', name);
  await page.click('#joinBtn');
  await expect(page.locator('#room')).toBeVisible({ timeout: 10000 });
}

async function expectConnected(page: Page) {
  await page.waitForFunction(() => {
    const debug = (window as any).__krogDebug;
    if (!debug) return false;
    const { peers } = debug();
    return peers.length > 0 && peers.every((p: any) => p.connectionState === 'connected');
  }, undefined, { timeout: 15000 });
}

test('gamle Loft-links og localStorage-nøgler migreres', async ({ browser }) => {
  const participant = await newParticipant(browser);
  const id = '00000000-0000-0000-0000-000000000123';
  const ownerToken = '00000000-0000-0000-0000-000000000456';

  await participant.page.goto('/krog.html');
  await participant.page.evaluate(
    ({ id, ownerToken }) => {
      localStorage.setItem('loft.name', 'Fra Loft');
      localStorage.setItem(`loft.owner.${id}`, ownerToken);
    },
    { id, ownerToken },
  );

  await participant.page.goto(`/loft.html?id=${id}`);
  await expect(participant.page).toHaveURL(new RegExp(`/krog\\.html\\?id=${id}$`));
  await expect(participant.page.locator('#nameInput')).toHaveValue('Fra Loft');
  await expect(participant.page.locator('#lobbyCloseBtn')).toBeVisible();

  const migrated = await participant.page.evaluate(
    ({ id }) => ({
      name: localStorage.getItem('krog.name'),
      ownerToken: localStorage.getItem(`krog.owner.${id}`),
      legacyName: localStorage.getItem('loft.name'),
      legacyOwnerToken: localStorage.getItem(`loft.owner.${id}`),
    }),
    { id },
  );
  expect(migrated).toEqual({
    name: 'Fra Loft',
    ownerToken,
    legacyName: null,
    legacyOwnerToken: null,
  });
});

test('deployeret frontend bruger samme origin til API og WebSocket', async ({ browser }) => {
  test.skip(!process.env.BASE_URL, 'kræver et deployet miljø');

  // Ingen config-stub her: testen skal bruge den ConfigMap-rendererede
  // config.js og bevise at tomme API-/WS-URL'er falder tilbage til origin.
  const permissions =
    browser.browserType().name() === 'firefox' ? {} : { permissions: ['microphone', 'camera'] };
  const ctx = await browser.newContext(permissions);
  const page = await ctx.newPage();

  await page.goto('/krog.html');
  await page.fill('#nameInput', uniqueName('origin'));
  await page.click('#createBtn');
  await expect(page.locator('#room')).toBeVisible({ timeout: 10000 });

  const origin = new URL(process.env.BASE_URL!).origin;
  expect(new URL(page.url()).origin).toBe(origin);
  await ctx.close();
});

test('to deltagere forbinder — lyd når frem', async ({ browser }) => {
  const alice = await newParticipant(browser);
  const bob = await newParticipant(browser);

  const id = await createKrog(alice.page, uniqueName('alice'));
  await joinKrog(bob.page, uniqueName('bob'), id);

  // Ingen medier ved join — forbindelsen etableres når Alice tænder mikrofonen.
  await startMic(alice.page);
  await expectConnected(alice.page);
  await expectConnected(bob.page);

  // Hver side ser den anden som ét kort med én remote audio-stream.
  await expect(alice.page.locator('#grid .participant-card')).toHaveCount(1);
  await expect(bob.page.locator('#grid .participant-card')).toHaveCount(1);

  // Alice deler lyd — Bob modtager hendes stream.
  await expect(bob.page.locator('#grid audio')).toHaveCount(1, { timeout: 10000 });

  // Bob starter sin mikrofon sekventielt (ingen offer-glare) — Alice hører ham.
  await startMic(bob.page);
  await expect(alice.page.locator('#grid audio')).toHaveCount(1, { timeout: 10000 });
});

test('forlad → leave → rejoin', async ({ browser }) => {
  const alice = await newParticipant(browser);
  const bob = await newParticipant(browser);

  const id = await createKrog(alice.page, uniqueName('alice'));
  await joinKrog(bob.page, uniqueName('bob'), id);
  await startMic(alice.page);
  await expectConnected(alice.page);
  await expectConnected(bob.page);

  // Alice forlader — Bob mister kortet.
  await alice.page.click('#leaveBtn');
  await expect(alice.page.locator('#room')).toBeHidden();
  await expect(bob.page.locator('#grid .participant-card')).toHaveCount(0, { timeout: 10000 });

  // Alice joiner igen via det samme link (navn/krog-id står stadig i lobbyen).
  await alice.page.click('#joinBtn');
  await expect(alice.page.locator('#room')).toBeVisible({ timeout: 10000 });
  await startMic(alice.page);
  await expectConnected(alice.page);
  await expectConnected(bob.page);
  await expect(bob.page.locator('#grid .participant-card')).toHaveCount(1);
});

test('link åbnes fra frisk kontekst (ny deltager)', async ({ browser }) => {
  const alice = await newParticipant(browser);
  const id = await createKrog(alice.page, uniqueName('alice'));

  const origin = await alice.page.evaluate(() => location.origin);
  const carol = await newParticipant(browser);
  await carol.page.goto(`${origin}/krog.html?id=${id}`);
  await carol.page.fill('#nameInput', uniqueName('carol'));
  await carol.page.click('#joinBtn');
  await expect(carol.page.locator('#room')).toBeVisible({ timeout: 10000 });

  await startMic(alice.page);
  await expectConnected(alice.page);
  await expectConnected(carol.page);
  await expect(alice.page.locator('#grid .participant-card')).toHaveCount(1);
  await expect(carol.page.locator('#grid .participant-card')).toHaveCount(1);
});

test('skærmdeling når frem (fake stream)', async ({ browser }) => {
  const alice = await newParticipant(browser);
  const bob = await newParticipant(browser);

  const id = await createKrog(alice.page, uniqueName('alice'));
  await joinKrog(bob.page, uniqueName('bob'), id);
  await startMic(alice.page);
  await expectConnected(alice.page);
  await expectConnected(bob.page);

  // Skærm-capture kan ikke automatiseres pålideligt i headless Chromium —
  // derfor startes en canvas-stream via test-hooken (samme RTC-sti som
  // getDisplayMedia: addMedia → renegotiation → remote video-track).
  await alice.page.evaluate(() => (window as any).__krogStartFakeScreen());

  await bob.page.waitForFunction(
    () => document.querySelectorAll('#grid .participant-card video').length >= 1,
    undefined,
    { timeout: 15000 },
  );
  await alice.page.waitForFunction(() => {
    const d = (window as any).__krogDebug?.();
    return !!d && d.screenOn;
  }, undefined, { timeout: 5000 });
});

// Fund 2026-09-12: WebRTC-lyden gik ud af telefonens højttaler i stedet for
// Bluetooth-earpluggene. Vælgeren dukker kun op hvor browseren eksponerer
// audiooutput-enheder (desktop Firefox/Chromium — ikke Android).
test('lydudgang kan vælges og sættes på fjernlyden (setSinkId)', async ({ browser }) => {
  const alice = await newParticipant(browser);
  const bob = await newParticipant(browser);

  const id = await createKrog(alice.page, uniqueName('alice'));
  await joinKrog(bob.page, uniqueName('bob'), id);
  await startMic(alice.page);
  // Bobs mikrofon giver tilladelsen der gør audiooutput-listen synlig, og
  // etablerer samtidig forbindelsen (Alice deler lyd, han modtager den).
  await startMic(bob.page);
  await expectConnected(alice.page);
  await expectConnected(bob.page);
  await expect(bob.page.locator('#grid audio')).toHaveCount(1, { timeout: 10000 });

  // Enhedslisten fyldes asynkront efter tilladelsen — vent kort på den, men
  // fejl ikke på runners uden lydenheder (der findes ingen audiooutput der).
  const debug = await bob.page.evaluate(async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const d = (window as any).__krogDebug?.();
      if (d && (!d.sinkSupported || d.outputDevices.length > 0)) return d;
      await new Promise((r) => setTimeout(r, 100));
    }
    return (window as any).__krogDebug();
  });
  test.skip(!debug.sinkSupported, 'browseren har ikke HTMLMediaElement.setSinkId');
  test.skip(!debug.sinkSelectable, 'browseren eksponerer ingen vælgbare audiooutput-enheder');

  await expect(bob.page.locator('#sinkWrap')).toBeVisible({ timeout: 10000 });
  const choices: string[] = await bob.page.$$eval('#sinkSelect option', (els) =>
    els.map((e) => (e as HTMLOptionElement).value),
  );
  const deviceId = choices.find((v) => v);
  expect(deviceId).toBeTruthy();

  await bob.page.selectOption('#sinkSelect', deviceId!);
  await bob.page.waitForFunction(
    (want) => {
      const el = document.querySelector<HTMLAudioElement>('#grid audio');
      return !!el && el.sinkId === want;
    },
    deviceId,
    { timeout: 5000 },
  );
});

// Fund 2026-09-13: fjernlyd gennem WebRTC alene lander i earpluggene, også med
// videospor — det er mikrofonen/capture der flytter lyden på Android. Sluk
// skal derfor frigive sporet (kill switch), ikke bare sætte enabled=false.
test('sluk mikrofon frigiver capture og kan tændes igen', async ({ browser }) => {
  const alice = await newParticipant(browser);
  const bob = await newParticipant(browser);

  const id = await createKrog(alice.page, uniqueName('alice'));
  await joinKrog(bob.page, uniqueName('bob'), id);
  await startMic(alice.page);
  await expectConnected(alice.page);
  await expectConnected(bob.page);

  await startMic(bob.page);
  expect((await bob.page.evaluate(() => (window as any).__krogDebug())).micHasStream).toBe(true);
  await expect(alice.page.locator('#grid .participant-card .badges')).toContainText('🎙');

  // Sluk = sporet stoppes og sendes ikke længere; forbindelsen består.
  await bob.page.click('#micBtn');
  await expect(bob.page.locator('#micBtn')).toContainText('Tænd mikrofon');
  const released = await bob.page.evaluate(() => (window as any).__krogDebug());
  expect(released.micOn).toBe(false);
  expect(released.micHasStream).toBe(false);
  await expectConnected(alice.page);
  await expect(alice.page.locator('#grid .participant-card .badges')).toContainText('🚫🎙');

  // Tænd igen: nyt capture + renegotiation, og Alice hører Bob som før.
  await bob.page.click('#micBtn');
  await expect(bob.page.locator('#micBtn')).toHaveText('Sluk mikrofon');
  expect((await bob.page.evaluate(() => (window as any).__krogDebug())).micHasStream).toBe(true);
  await expect(alice.page.locator('#grid audio')).toHaveCount(1, { timeout: 10000 });
  await expectConnected(alice.page);
  await expectConnected(bob.page);
});
