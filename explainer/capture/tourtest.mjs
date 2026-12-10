import { chromium } from 'playwright-core';
const OUT = '/tmp/claude-1000/s/995431983717/scratchpad/tour';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', args: ['--autoplay-policy=no-user-gesture-required',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com'] });
const ctx = await b.newContext({ viewport: { width: 1600, height: 900 }, permissions: ['clipboard-read','clipboard-write'] });
const p = await ctx.newPage();
p.on('console', m => { if (['error','warning'].includes(m.type())) console.log('CONSOLE', m.type(), m.text().slice(0,200)); });
p.on('pageerror', e => console.log('PAGEERR', e.message));
await p.goto('http://localhost:5179/demo/index.html'); await p.waitForTimeout(4000);
await p.screenshot({ path: `${OUT}-00.png` });
await p.click('#startTour');
const t0 = Date.now();
for (let i = 1; i <= 19; i++) { await p.waitForTimeout(6000); await p.screenshot({ path: `${OUT}-${String(i).padStart(2,'0')}.png` });
  console.log(i, ((Date.now()-t0)/1000).toFixed(0)+'s', await p.evaluate(() => document.querySelector('.chap.active')?.textContent)); }
await b.close();
