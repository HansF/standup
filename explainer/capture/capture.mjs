import { chromium } from 'playwright-core';
const OUT = '/home/hans/standup/explainer/assets/screens';
const URL = 'http://localhost:5179/#3zq2-cya5-m7cm';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', args: [
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, permissions: ['clipboard-read','clipboard-write','camera','microphone'] });
const T0 = new Date('2026-12-09T15:15:00');
async function open(name, opts = {}) {
  const p = await ctx.newPage();
  if (opts.viewport) await p.setViewportSize(opts.viewport);
  await p.clock.install({ time: opts.time ?? T0 });
  await p.addInitScript((n) => { localStorage.setItem('standup:nostrEnabled', 'false'); localStorage.setItem('standup:userName', n); }, name);
  await p.goto(opts.url ?? URL); await p.waitForTimeout(1500);
  return p;
}
const shot = async (p, n, o = {}) => { await p.evaluate(() => document.activeElement?.blur()); await p.waitForTimeout(700); await p.screenshot({ path: `${OUT}/${n}.png`, ...o }); console.log('shot', n); };
async function addTopic(p, text) {
  await p.getByPlaceholder(/working on/).fill(text);
  await p.getByRole('button', { name: /Add topic/ }).click(); await p.waitForTimeout(500);
}
const hans = await open('Hans');
await shot(hans, '01-empty');
await hans.getByRole('button', { name: /Copy invite link/ }).click(); await shot(hans, '02-copied');
await hans.waitForTimeout(2500);
await hans.getByPlaceholder(/working on/).fill('Friday deploy: brave or reckless?'); await shot(hans, '03-typing');
await hans.getByRole('button', { name: /Add topic/ }).click(); await shot(hans, '04-hans-topic');
// next morning: teammates join
const maya = await open('Maya');
await addTopic(maya, 'Office plant needs a code owner');
await addTopic(maya, "Coffee machine returns 418: I'm a teapot");
const sam = await open('Sam');
await addTopic(sam, 'Who named the database final_final_v3?');
await addTopic(sam, 'The rubber duck wants a promotion');
await shot(hans, '05-team-joined', { fullPage: true });
await maya.bringToFront();
await shot(maya, '05b-maya-view');
await hans.bringToFront();
await hans.getByRole('button', { name: /Start stand-up/ }).first().click(); await shot(hans, '06-live-hans');
await shot(hans, '06-live-hans-full', { fullPage: true });
await shot(sam, '07-live-sam-view');
await hans.getByRole('button', { name: /Pass talking stick/ }).first().click(); await shot(hans, '08-passed-to-maya');
await shot(maya, '08b-maya-holds');
// Maya picks Sam's database topic
await maya.getByText('Who named the database final_final_v3?').click({ force: true }); await shot(maya, '09-sam-db-topic');
// it runs long
for (const p of [hans, maya, sam]) await p.clock.fastForward(320_000);
await shot(hans, '10-running-long');
await hans.getByRole('button', { name: /Vote to wrap up/ }).first().click(); await shot(hans, '11-vote-1');
await maya.getByRole('button', { name: /Vote to wrap up/ }).first().click(); await shot(hans, '12-parked', { fullPage: true });
console.log('--- after park ---\n' + (await hans.locator('body').innerText()).slice(0, 900));

await hans.bringToFront();
await hans.getByRole('button', { name: /Copy recap/ }).click(); await shot(hans, '15-recap-copied', { fullPage: true });
console.log('RECAP:\n' + await hans.evaluate(() => navigator.clipboard.readText()));
await hans.getByText('Video & screen sharing').click(); await hans.waitForTimeout(3000); await shot(hans, '16-video-on', { fullPage: true });
await hans.getByText('Video & screen sharing').click(); await hans.waitForTimeout(800);
await hans.getByRole('button', { name: /Connect peer/ }).click(); await shot(hans, '17-connect-peer');
await hans.keyboard.press('Escape');
await hans.getByText(/^Nostr$/).click(); await hans.waitForTimeout(1500); await shot(hans, '18-nostr-on', { fullPage: true });
await hans.getByText(/^Nostr$/).click(); await hans.waitForTimeout(800);
console.log(await hans.locator('footer, .app-footer').last().innerText().catch(()=>'nofooter'));
// pop-out HUD (Document PiP can't open headless: render the same HUD route at its real size)
await hans.close();
const hud = await open('Hans', { url: 'http://localhost:5179/?popout=1#3zq2-cya5-m7cm', viewport: { width: 348, height: 640 } });
await shot(hud, '13-popout-hud', { fullPage: true });
// phone
await sam.close();
const phone = await open('Sam', { viewport: { width: 390, height: 844 } });
await shot(phone, '14-phone');
await b.close();
