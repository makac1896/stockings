// End-to-end test for the core game: drives the real index.html in Chromium against local Postgres (via mock-supabase.js).
// Usage: NODE_PATH=<dir with pg, @supabase/supabase-js, playwright> SHOTS=<dir> node tests/e2e.js
const { chromium } = require('playwright');
const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const BASE = 'http://localhost:54321', SHOTS = process.env.SHOTS || '/tmp/shots', PW = 'santa-secret';
fs.mkdirSync(SHOTS, { recursive: true });
const psql = sql => execFileSync('psql', ['-h', '/tmp', '-p', '54329', '-U', 'postgres', '-X', '-At', '-c', sql]).toString().trim();
let pass = 0, fail = 0;
const check = (name, ok, extra) => { (ok ? pass++ : fail++); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  -> ' + extra)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png` });
const errs = [];

const answerFor = name => +psql(`select r.final_pos from rounds r join attempts a on a.id=r.attempt_id join players p on p.id=a.player_id where p.name='${name}' and r.picked is null order by a.created_at desc, r.round_no limit 1`);
async function slotX(page) { const xs = await page.$$eval('.sk', e => e.map(x => x.getBoundingClientRect().x)); return [0, 1, 2].sort((a, b) => xs[a] - xs[b]); } // element ids by visual slot
const pickPhase = p => p.waitForFunction(() => typeof G !== 'undefined' && G && G.phase === 'pick', null, { timeout: 60000 });
async function layoutOk(page, label) {
  const r = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight }));
  check(`no overflow: ${label} (${r.iw}x${r.ih})`, r.sw <= r.iw && r.sh <= r.ih + 1, JSON.stringify(r));
}
// the stockings must actually be painted: hide them, screenshot the window, compare
async function stockingsVisible(page, label) {
  const win = page.locator('#win');
  const a = await win.screenshot();
  await page.addStyleTag({ content: '.sk{visibility:hidden !important}' });
  const b = await win.screenshot();
  await page.evaluate(() => { document.querySelectorAll('style').forEach(s => { if (s.textContent.includes('.sk{visibility:hidden !important}')) s.remove(); }); });
  check(`stockings are painted: ${label}`, Buffer.compare(a, b) !== 0);
  const ids = await page.$$eval('[id]', els => { const m = {}; els.forEach(e => m[e.id] = (m[e.id] || 0) + 1); return Object.keys(m).filter(k => m[k] > 1); });
  check(`all element ids unique: ${label}`, ids.length === 0, ids.join(','));
}
// plays one play through the real UI. plan[i]: 'ok' | 'miss'. Returns once the result screen is up.
async function play(page, name, plan, tag, vpLabel) {
  for (let i = 0; i < plan.length; i++) {
    await pickPhase(page);
    if (tag && i === 0) { await stockingsVisible(page, `${vpLabel} pick`); await shot(page, `${tag}-pick`); await layoutOk(page, `${vpLabel} pick`); }
    const ans = answerFor(name), ids = await slotX(page);
    check(`${vpLabel} ${name} round ${i + 1}: hearts shown`, (await page.locator('.hearts i').count()) === 3);
    const target = plan[i] === 'ok' ? ans : (ans + 1 + (i % 2)) % 3;
    await page.click('#sk' + ids[target]);
    if (plan[i] === 'ok') {
      await page.waitForSelector('#gt:has-text("Correct")', { timeout: 10000 });
      const lab = await page.$eval('#sk' + ids[ans] + ' .lab', e => e.textContent);
      const others = await Promise.all(ids.filter((_, k) => k !== ans).map(id => page.$eval('#sk' + id + ' .lab', e => e.textContent)));
      check(`${vpLabel} ${name} round ${i + 1}: tapped chocolate says Chocolate, others Coal`, lab === 'Chocolate' && others.every(x => x === 'Coal'), JSON.stringify({ lab, others }));
    } else {
      await page.waitForSelector('.t-coal, .t-win', { timeout: 10000 });
      check(`${vpLabel} ${name} miss: never says Correct`, !/Correct/.test(await page.innerText('body')));
      const lab = await page.$eval('#sk' + ids[ans] + ' .lab', e => e.textContent);
      check(`${vpLabel} ${name} miss: chocolate revealed under the real slot`, lab === 'Chocolate', lab);
      return;
    }
  }
  await page.waitForSelector('[data-act=lb]', { timeout: 15000 }); await sleep(300);
}

(async () => {
  psql("drop schema public cascade; create schema public; grant usage on schema public to public;");
  execSync('psql -h /tmp -p 54329 -U postgres -X -q -v ON_ERROR_STOP=1 -f ' + __dirname + '/../schema.sql 2>&1 | grep -v NOTICE || true', { shell: '/bin/bash' });
  psql("select set_host_password('" + PW + "')");
  const browser = await chromium.launch();
  const mk = async (vp, scale) => {
    const c = await browser.newContext({ viewport: vp, deviceScaleFactor: scale || 1 }); const p = await c.newPage();
    p.on('pageerror', e => errs.push(e.message)); p.on('response', r => { if (r.status() >= 400 && /rest\/v1/.test(r.url())) console.log('HTTP', r.status(), r.url().split('/rest/v1/')[1]); }); p.on('console', m => m.type() === 'error' && !/realtime|status of 400/.test(m.text()) && errs.push(m.text()));
    return { c, p };
  };

  // ---- board open before anyone plays (live updates) ----
  const B = await mk({ width: 1280, height: 800 });
  await B.p.goto(BASE + '/#/board'); await B.p.waitForSelector('.board'); await sleep(500);
  check('board: no candy count / stock bar anywhere', !(await B.p.$('.sack')) && !/left|sack|treats/i.test(await B.p.innerText('.board')));
  await shot(B.p, 'board-empty');

  // ---- join validation ----
  const P = await mk({ width: 390, height: 844 }, 2), p = P.p;
  await p.goto(BASE + '/'); await p.waitForSelector('#nm');
  await shot(p, 'join'); await layoutOk(p, 'join 390');
  check('join: 3 hearts, no "x of y" text', (await p.locator('.hearts i.on').count()) === 3);
  await p.fill('#nm', 'Maka'); await p.click('#go');
  check('join: student number required', /student number/.test(await p.textContent('#err')));
  await p.fill('#sn', 'abc'); await p.click('#go');
  check('join: malformed number rejected', /digits only/.test(await p.textContent('#err')));
  check('join: nothing created yet', psql('select count(*) from players') === '0');
  await p.fill('#sn', '20000001'); await p.click('#go');

  // ---- play 1: clear all 3 rounds -> 2 gummies + 1 bar ----
  await play(p, 'Maka', ['ok', 'ok', 'ok'], 'p390-1', '390');
  check('play 1: result says chocolate', /Chocolate!/.test(await p.innerText('body')));
  check('play 1: result lists 2 gummies + a chocolate bar', /2 gummies \+ a chocolate bar/.test(await p.innerText('.say')), await p.innerText('.say'));
  check('play 1: 2 hearts left', (await p.locator('.hearts i.on').count()) === 2);
  check('play 1: 700 points', /700 points/.test(await p.innerText('.pts')), await p.innerText('.pts'));
  check('play 1: no counts/gamble/streak/double text', !/double|streak|cash out|sack|left in|remaining/i.test(await p.innerText('body')));
  await shot(p, 'p390-1-result'); await layoutOk(p, 'result 390');
  check('db: Maka best = 1 bar, 2 gummies', psql("select chocolates||','||gummies from attempts where finished") === '1,2');

  // ---- play 2: miss in round 1 -> still owed only the best play (no summing) ----
  await p.click('[data-act=again]'); await play(p, 'Maka', ['miss'], null, '390');
  check('play 2: coal title, 1 heart left', /Coal!/.test(await p.innerText('body')) && (await p.locator('.hearts i.on').count()) === 1);
  check('play 2: 1 gummy won', /1 gummy/.test(await p.innerText('.say')));
  await shot(p, 'p390-2-coal');

  // ---- claim ticket shows best play only ----
  await p.click('[data-act=claim]'); await p.waitForSelector('.ticket');
  const tk = await p.innerText('.ticket');
  check('claim: 2 gummies and 1 chocolate bar (best play, not summed)', /2\s*gummies/i.test(tk) && /1\s*chocolate bar\b/i.test(tk) && !/bars/.test(tk), tk.replace(/\n/g, ' | '));
  await shot(p, 'p390-claim'); await layoutOk(p, 'claim 390');
  const code = (await p.innerText('.ticket .code')).trim();
  await p.click('[data-act=back]');

  // ---- play 3: clear 2 rounds then miss -> 2 gummies, no bar ----
  await p.waitForSelector('[data-act=again]'); await p.click('[data-act=again]');
  await play(p, 'Maka', ['ok', 'ok', 'miss'], null, '390');
  check('play 3: 0 hearts and no more tries offered', (await p.locator('.hearts i.on').count()) === 0 && !(await p.$('[data-act=again]')));
  check('db: still exactly 1 bar owed in total (best play)', psql("select count(*) from attempts a where a.chocolates>0") === '1');

  // ---- second player on a small phone: participation prize ----
  const Q = await mk({ width: 360, height: 640 }), q = Q.p;
  await q.goto(BASE + '/'); await q.waitForSelector('#nm'); await layoutOk(q, 'join 360x640');
  await q.fill('#nm', 'Sam'); await q.fill('#sn', '20000002'); await q.click('#go');
  await play(q, 'Sam', ['miss'], 'p360', '360');
  check('Sam: 1 gummy participation prize', /1 gummy/.test(await q.innerText('.say')));
  await shot(q, 'p360-coal'); await layoutOk(q, 'result 360x640');
  await q.click('[data-act=claim]'); await q.waitForSelector('.ticket');
  check('Sam claim: 1 gummy, no bar', /1\s*gummy/i.test(await q.innerText('.ticket')) && !/chocolate bar/i.test(await q.innerText('.ticket')));

  // ---- board feed + leaderboard ----
  await sleep(4500);
  const feed = await B.p.innerText('#bf'), lb = await B.p.innerText('#bl');
  check('board: feed says Maka won 2 gummies + a chocolate bar', /Maka won 2 gummies \+ a chocolate bar/.test(feed), feed);
  check('board: leaderboard has Maka with points', /Maka/.test(lb) && /1[0-9]{3}|700/.test(lb), lb);
  check('board: QR present and big', await B.p.$eval('.qr svg', e => e.getBoundingClientRect().width) > 200);
  await shot(B.p, 'board-live');
  check('board: still no stock text', !/left|sack|treats/i.test(await B.p.innerText('.board')));

  // ---- desk ----
  const D = await mk({ width: 390, height: 844 }, 2), d = D.p;
  await d.goto(BASE + '/#/desk'); await d.fill('#pw', 'wrong'); await d.click('#op'); await d.waitForSelector('text=Wrong password');
  await d.fill('#pw', PW); await d.click('#op'); await d.waitForSelector('.drow');
  const list = await d.innerText('#dbody');
  check('desk: lists Maka with 2 gummies + chocolate bar, Sam with 1 gummy', /Maka[\s\S]*2 gummies \+ a chocolate bar/.test(list) && /Sam[\s\S]*1 gummy/.test(list), list);
  await shot(d, 'desk-list'); await layoutOk(d, 'desk 390');
  const spill = await d.$$eval('.drow', rows => rows.filter(r => { const R = r.getBoundingClientRect(); return [...r.querySelectorAll('button,span,b')].some(e => { const b = e.getBoundingClientRect(); return b.right > R.right + 1 || b.left < R.left - 1; }); }).length);
  check('desk: nothing spills outside its row', spill === 0, spill);
  const ov = await d.$$eval('.drow .who', ws => ws.some((w, i) => { const g = w.parentElement.querySelector('button').getBoundingClientRect(), b = w.getBoundingClientRect(); return b.right > g.left + 1; }));
  check('desk: name never sits under the Give button', !ov);
  check('desk: no game-state tab / levers', !(await d.$('.dtabs')) && !/jackpot|difficulty/i.test(await d.innerText('body')));
  await d.fill('#q', code); await d.waitForSelector('.dcard.g');
  check('desk lookup: ready to give', /READY TO GIVE/.test(await d.innerText('.dcard')));
  await shot(d, 'desk-lookup');
  await d.click('#dbody [data-act=give]'); await d.waitForSelector('.dcard.r', { timeout: 8000 });
  check('desk: after give -> already claimed', /ALREADY CLAIMED/.test(await d.innerText('.dcard')));
  check('db: gives recorded 1 bar + 2 gummies', psql("select coalesce(sum(qty),0)||','||coalesce(sum(qty_gummies),0) from gives") === '1,2');
  await d.click('[data-act=dback]'); await sleep(600);
  check('desk: Maka gone from owed list, Sam stays', !/Maka/.test(await d.innerText('#dbody')) && /Sam/.test(await d.innerText('#dbody')));
  // claim ticket on the phone now says claimed
  await p.click('[data-act=claim]').catch(() => {}); await sleep(5600);
  check('phone claim ticket: nothing left to claim after give', /Already claimed/.test(await p.innerText('.ticket').catch(() => '')));
  const dl = d.waitForEvent('download'); await d.click('[data-act=export]'); const dw = await dl, csv = fs.readFileSync(await dw.path(), 'utf8');
  check('export: has gummy and chocolate columns', /gummies_earned/.test(csv) && /chocolates_given/.test(csv) && /20000001/.test(csv));

  // ---- all three viewports for the stockings (visibility + no overflow) ----
  for (const [w, h] of [[320, 568], [375, 667], [412, 915], [768, 1024]]) {
    const V = await mk({ width: w, height: h }), v = V.p;
    await v.goto(BASE + '/'); await v.waitForSelector('#nm');
    const sn = String(30000000 + w); await v.fill('#nm', 'V' + w); await v.fill('#sn', sn); await v.click('#go');
    await pickPhase(v); await stockingsVisible(v, `${w}x${h} pick`); await layoutOk(v, `pick ${w}x${h}`);
    await shot(v, `vp-${w}`); await V.c.close();
  }

  // ---- wrong database version must show a clear screen, never freeze ----
  psql("alter function game_version() rename to game_version_x");
  const W = await mk({ width: 390, height: 844 }); await W.p.goto(BASE + '/'); await W.p.waitForSelector('text=needs an update', { timeout: 8000 }).catch(() => {});
  check('version mismatch: shows update screen, not a frozen game', /needs an\s*update/i.test(await W.p.innerText('body')));
  psql("alter function game_version_x() rename to game_version");

  check('no JS or console errors', errs.length === 0, errs.join(' | '));
  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(1); });
