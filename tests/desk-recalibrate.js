// Desk "Game state" tab + the recalibration pop-up, driven in a real browser against seeded data.
// Needs the mock server, local Postgres with schema.sql loaded (same as e2e.js).
const { chromium } = require('playwright'); const { execFileSync } = require('child_process');
const q = s => execFileSync('psql', ['-h', '/tmp', '-p', '54329', '-U', 'postgres', '-X', '-At', '-c', s]).toString().trim();
let bad = 0; const check = (n, ok, d) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  -> ' + d)); if (!ok) bad++; };
function seed(budget, perPlayer, n) {
  q("truncate gives, rounds, attempts, events, players restart identity cascade");
  q("select set_host_password('santa-secret')");
  for (let i = 0; i < n; i++) {
    q(`select join_game('P${i}','${90000000 + i}','seed-token-aaaa-bbbb-cccc-${i}')`);
    q(`insert into attempts(player_id, finished, chocolates, rounds_cleared, score) select id, true, ${perPlayer}, 2, 300 from players where name='P${i}'`);
  }
  q(`update game_settings set candy_budget=${budget}, ladder='{0,0,1,1,2,3,5}', swap_scale=1, expected_players=50, review_every=5, last_review_owed=0, jackpot_enabled=true`);
}
async function desk(b) {
  const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message)); p.errs = errs;
  await p.goto('http://localhost:54321/#/desk'); await p.waitForSelector('input[type=password]');
  await p.fill('input[type=password]', 'santa-secret'); await p.keyboard.press('Enter'); return p;
}
(async () => {
  const b = await chromium.launch();
  // 1) burning too fast: pop-up appears on its own, preview, accept
  seed(30, 2, 12);                                              // 24 of 30 gone after 12 of 50 players
  let p = await desk(b);
  await p.waitForSelector('#dmodal', { timeout: 15000 });
  let t = await p.innerText('#dmodal');
  check('hot: pop-up says running hot with remaining chocolates and burn rate', /running hot/i.test(t) && /6 left|\b6\b/.test(t) && /per player/.test(t), t);
  await p.click('[data-act=mshow]'); await p.waitForSelector('.diff');
  t = await p.innerText('#dmodal');
  check('preview shows now vs new bounds and difficulty', /NOW/.test(t) && /NEW/.test(t) && /Difficulty/.test(t) && /Accept/.test(t), t);
  check('nothing changed before accepting', q('select ladder::text || swap_scale from game_settings') === '{0,0,1,1,2,3,5}1');
  await p.click('[data-act=maccept]'); await p.waitForFunction(() => !document.getElementById('dmodal'), null, { timeout: 8000 });
  const after = q("select ladder::text, swap_scale from game_settings");
  check('accepting applies a stricter setup', after !== '{0,0,1,1,2,3,5}|1' && /^\{0,0,/.test(after), after);
  check('no re-prompt right after accepting (review marker moved)', q('select last_review_owed from game_settings') === '24');
  await p.waitForTimeout(4500); check('still no pop-up', (await p.locator('#dmodal').count()) === 0);
  check('no JS errors (hot)', p.errs.length === 0, p.errs.join('|')); await p.context().close();

  // 2) too strict: pop-up says so
  seed(100, 1, 20); p = await desk(b);                          // 20 of 100 gone after 20 of 50 players
  await p.waitForSelector('#dmodal', { timeout: 15000 }); t = await p.innerText('#dmodal');
  check('cold: pop-up says too strict', /too strict/i.test(t), t);
  await p.click('[data-act=msnooze]'); await p.waitForFunction(() => !document.getElementById('dmodal'));
  check('"Not now" moves the review marker', q('select last_review_owed from game_settings') === '20');
  check('no JS errors (cold)', p.errs.length === 0, p.errs.join('|')); await p.context().close();

  // 3) on track: silent, and the Game state tab lets the host pull levers by hand
  seed(45, 1, 18); q("update game_settings set review_every=3"); p = await desk(b);
  await p.waitForTimeout(5500);
  check('on track: no pop-up', (await p.locator('#dmodal').count()) === 0);
  await p.click('#tabstate'); await p.waitForSelector('.gs');
  t = await p.innerText('.gs'); check('state tab shows stats, rates and levers', /players/.test(t) && /HOW OFTEN/i.test(t) && /Levers/i.test(t) && /Difficulty/.test(t), t);
  await p.click('[data-act=lvl][data-r="4"][data-d="-1"]'); await p.click('[data-act=scl][data-v="1.25"]');
  check('Preview & apply enables after a change', !(await p.$eval('[data-act=prev]', e => e.disabled)));
  await p.click('[data-act=prev]'); await p.waitForSelector('.diff');
  await p.click('[data-act=maccept]'); await p.waitForFunction(() => !document.getElementById('dmodal'));
  check('manual levers saved (4 rounds now pays 1, harder)', q("select ladder::text || swap_scale from game_settings") === '{0,0,1,1,1,3,5}1.25', q("select ladder::text || swap_scale from game_settings"));
  await p.click('[data-act=sugg]'); await p.waitForSelector('#dmodal'); await p.click('[data-act=mback]');
  check('suggest anytime, and Back closes without changing', q("select ladder::text from game_settings") === '{0,0,1,1,1,3,5}');
  check('no JS errors (state tab)', p.errs.length === 0, p.errs.join('|'));
  await b.close(); console.log(bad ? `\nFAILED ${bad}` : '\nALL PASS'); process.exit(bad ? 1 : 0);
})();
