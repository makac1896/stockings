// Plays real games in the browser and checks that what is SHOWN matches what the server decided.
// Needs the mock server (tests/mock-supabase.js) and local Postgres, like e2e.js.
const { chromium } = require('playwright'); const { execFileSync } = require('child_process');
const q = s => execFileSync('psql', ['-h', '/tmp', '-p', '54329', '-U', 'postgres', '-Atc', s]).toString().trim();
let bad = 0; const check = (n, ok, d) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  -> ' + d)); if (!ok) bad++; };
async function pickPhase(p) { await p.waitForFunction(() => G && G.phase === 'pick', null, { timeout: 60000 }); }
async function slotEls(p) { const xs = await p.$$eval('.sk', e => e.map(x => x.getBoundingClientRect().x)); return [0, 1, 2].sort((a, b) => xs[a] - xs[b]); }
(async () => {
  const b = await chromium.launch(); const errs = [];
  // A) every round of a full 6-round run: tapping the chocolate says Correct and labels the tapped stocking "Chocolate"
  for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
    const p = await (await b.newContext({ viewport: vp })).newPage(); p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
    await p.goto('http://localhost:54321/'); await p.waitForSelector('#nm');
    await p.fill('#nm', 'Bot' + vp.width); await p.fill('#sn', String(50000000 + Math.floor(Math.random() * 9999999))); await p.click('#go');
    for (let r = 1; r <= 6; r++) {
      await pickPhase(p);
      check(`${vp.width}: round ${r} hearts show 3 full`, (await p.locator('.hearts i.on').count()) === 3);
      const final = +q("select final_pos from rounds order by ctid desc limit 1"), ids = await slotEls(p);
      await p.click('#sk' + ids[final]);
      await p.waitForSelector('#gt:has-text("Correct")', { timeout: 10000 });
      const lab = await p.$eval('#sk' + ids[final] + ' .lab', e => e.textContent);
      const others = await Promise.all(ids.filter((_, i) => i !== final).map(id => p.$eval('#sk' + id + ' .lab', e => e.textContent)));
      check(`${vp.width}: round ${r} tapped = Chocolate, others = Coal`, lab === 'Chocolate' && others.every(x => x === 'Coal'), JSON.stringify({ lab, others }));
      if (r === 6) break;
      const next = await Promise.race([p.waitForSelector('[data-act=double]', { timeout: 15000 }).then(() => 'dec'), p.waitForSelector('[data-act=gdouble]', { timeout: 15000 }).then(() => 'gam'), p.waitForFunction(() => G && G.phase === 'pick' && G.rd && G.rd.round_no > 0 && false, null, { timeout: 15000 }).catch(() => 'x')]).catch(() => null);
      if (await p.locator('[data-act=gdouble]').count()) { check(`${vp.width}: double button is first and the primary`, await p.$eval('.btn.dbl', e => e.nextElementSibling.classList.contains('keep'))); await p.click('[data-act=gdouble]', { force: true }); await pickPhaseOrDecision(p); }
      if (await p.locator('[data-act=double]').count()) { await p.click('[data-act=double]', { force: true }); }
    }
    await p.waitForTimeout(500); await p.context().close();
  }
  // B) a miss: tap a coal stocking at a random visual slot, never says Correct, hearts drop by one
  for (let t = 0; t < 4; t++) {
    const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage(); p.on('pageerror', e => errs.push(e.message));
    await p.goto('http://localhost:54321/'); await p.waitForSelector('#nm');
    await p.fill('#nm', 'Miss' + t); await p.fill('#sn', String(60000000 + Math.floor(Math.random() * 9999999))); await p.click('#go');
    await pickPhase(p); const final = +q("select final_pos from rounds order by ctid desc limit 1"), ids = await slotEls(p);
    await p.click('#sk' + ids[(final + 1 + (t % 2)) % 3]); await p.waitForSelector('.t-coal');
    check(`miss ${t}: no points, 2 hearts left`, (await p.locator('.hearts i.on').count()) === 2 && /0 points/.test(await p.textContent('.pts')) && !/Correct/.test(await p.innerText('body')));
    check(`miss ${t}: chocolate revealed under the real slot`, await p.$eval('#sk' + ids[final] + ' .lab', e => e.textContent) === 'Chocolate');
    await p.context().close();
  }
  check('no JS errors', errs.length === 0, errs.join(' | '));
  await b.close(); console.log(bad ? `\nFAILED ${bad}` : '\nALL PASS'); process.exit(bad ? 1 : 0);
})();
async function pickPhaseOrDecision(p) { await p.waitForSelector('#cab.m-peek, [data-act=double]', { timeout: 15000 }).catch(() => {}); }
