// End-to-end test: drives the real index.html in Chromium against the local Postgres (via mock-supabase.js).
// Usage: NODE_PATH=<dir with pg, @supabase/supabase-js and playwright> SHOTS=<dir> node tests/e2e.js
const { chromium } = require('playwright');
const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const BASE = 'http://localhost:54321', SHOTS = process.env.SHOTS || '/tmp/shots', PW = 'santa-secret';
fs.mkdirSync(SHOTS, { recursive: true });
const psql = sql => execFileSync('psql', ['-h', '/tmp', '-p', '54329', '-U', 'postgres', '-X', '-At', '-c', sql]).toString().trim();
let pass = 0, fail = 0;
const check = (name, ok, extra) => { (ok ? pass++ : fail++); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  -> ' + extra)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PHONES = { p390: { width: 390, height: 844 }, p375: { width: 375, height: 667 } };
const SECRETS = new Set();   // student numbers: must never appear on any screen or in any non-host response
const setGamble = c => psql(`create or replace function cfg_gamble_chance() returns float8 language sql immutable as $$ select ${c} $$`);

async function layoutOk(page, label, allowScrollY) {
  const r = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight }));
  check(`no overflow: ${label} (${r.iw}x${r.ih}, content ${r.sw}x${r.sh})`, r.sw <= r.iw && (allowScrollY || r.sh <= r.ih + 1), JSON.stringify(r));
}
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png` });
async function pickSlot(page, slot) {
  const box = await page.locator('#win .cell').nth(slot).boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}
const answerFor = name => +psql(`select r.final_pos from rounds r join attempts a on a.id=r.attempt_id join players p on p.id=a.player_id where p.name='${name}' and r.picked is null order by a.created_at desc, r.round_no limit 1`);

// Plays one play through the real UI.
// plan[i] = 'ok' | 'miss' for the i-th pick. opts.gamble 'accept'|'decline'; opts.cash 'cash'|'double'; opts.tag = screenshot prefix
async function playPlay(page, name, plan, opts = {}) {
  let n = 0, seen = {};
  for (let guard = 0; guard < 40; guard++) {
    const which = await Promise.race([
      page.waitForSelector('#cab.m-pick', { timeout: 40000 }).then(() => 'pick'),
      page.waitForSelector('[data-act=gkeep]', { timeout: 40000 }).then(() => 'gamble'),
      page.waitForSelector('[data-act=cash]', { timeout: 40000 }).then(() => 'cash'),
      page.waitForSelector('[data-act=lb]:below(#cab.m-rv)', { timeout: 40000 }).then(() => 'result')
    ]).catch(() => 'timeout');
    if (which === 'timeout') throw new Error('stuck waiting for a screen');
    if (which === 'result') { await sleep(250); return; }
    if (which === 'gamble') {
      if (opts.tag && !seen.g) { seen.g = 1; await shot(page, `${opts.tag}-gamble`); await layoutOk(page, `${opts.tag} gamble offer`); }
      await page.click(opts.gamble === 'accept' ? '[data-act=gdouble]' : '[data-act=gkeep]'); await page.waitForSelector('[data-act=gkeep]', { state: 'detached' }); continue;
    }
    if (which === 'cash') {
      if (opts.tag && !seen.c) { seen.c = 1; await shot(page, `${opts.tag}-cashout`); await layoutOk(page, `${opts.tag} cash-out offer`); }
      await page.click(opts.cash === 'double' ? '[data-act=double]' : '[data-act=cash]'); await page.waitForSelector('[data-act=cash]', { state: 'detached' }); continue;
    }
    // pick screen. Wait for the pick phase text to be fully there, then answer
    await sleep(120);
    const rno = n + 1, round = await page.textContent('#gs');
    if (opts.tag && n === 0 && !seen.first) {
      seen.first = 1;
      await shot(page, `${opts.tag}-pick`); await layoutOk(page, `${opts.tag} pick`);
    }
    if (await page.locator('#tmr.on').count()) opts.timerSeen = true;
    if (plan[n] === 'wait') {            // let the pressure timer run out: the page must pick for us
      await page.waitForSelector('#cab:not(.m-pick)', { timeout: 12000 }); opts.autoPicked = true; n++; await sleep(200); continue;
    }
    const ans = answerFor(name);
    await pickSlot(page, plan[n] === 'ok' ? ans : (ans + 1) % 3);
    if (opts.tag && plan[n] === 'ok' && n === 1) { await sleep(450); await shot(page, `${opts.tag}-streak-burst`); await layoutOk(page, `${opts.tag} streak burst`); }
    n++;
    await page.waitForSelector('#cab:not(.m-pick)', { timeout: 15000 });
    await sleep(200);
  }
  throw new Error('play did not finish');
}
const resultSel = '#cab.m-rv';
const again = async page => { await page.click('[data-act=again]'); await page.waitForSelector('#cab.m-peek'); };

(async () => {
  psql("drop schema public cascade; create schema public; grant usage on schema public to public;");
  execSync('psql -h /tmp -p 54329 -U postgres -X -q -v ON_ERROR_STOP=1 -f ' + __dirname + '/../schema.sql 2>&1 | grep -v NOTICE || true', { shell: '/bin/bash' });
  psql("select set_host_password('" + PW + "')");
  setGamble(0);
  const browser = await chromium.launch();
  const mk = async (vp, scale) => {
    const c = await browser.newContext({ viewport: vp, deviceScaleFactor: scale || 1 }); const p = await c.newPage();
    p.on('pageerror', e => check('no JS error', false, e.message));
    p.on('response', async r => { if (!/rpc\/host_|\/rest\/v1\/rpc\/host/.test(r.url()) && /\/rest\/v1\//.test(r.url())) { try { const t = await r.text(); for (const sn of SECRETS) if (t.includes(sn)) check('student number leaked in an API response', false, r.url()); } catch (e) {} } });
    return { c, p };
  };
  const noLeak = async (page, label) => { const t = await page.evaluate(() => document.body.innerText + document.body.innerHTML); check(`student number not on screen: ${label}`, ![...SECRETS].some(sn => t.includes(sn)), label); };

  // ---------- main screen open BEFORE any play, to prove live updates ----------
  const B = await mk({ width: 1280, height: 800 });
  await B.p.goto(BASE + '/#/board'); await B.p.waitForSelector('.board'); await sleep(600);
  await shot(B.p, 'board-1280-empty');

  // ---------- Maka, phone 390x844 ----------
  const P = await mk(PHONES.p390, 2), p = P.p;
  await p.goto(BASE + '/'); await p.waitForSelector('#nm');
  await shot(p, 'p390-1-join'); await layoutOk(p, 'join 390x844');
  await p.fill('#nm', 'Maka'); await p.click('#go');
  check('join: student number is required', /student number/.test(await p.textContent('#err')), await p.textContent('#err'));
  await p.fill('#sn', 'abc'); await p.click('#go');
  check('join: malformed student number rejected in the UI', /digits only/.test(await p.textContent('#err')));
  check('join: nothing was created yet', psql('select count(*) from players') === '0');
  SECRETS.add('20000001');
  await p.fill('#sn', '20000001'); await p.click('#go');
  await sleep(400);
  check('student number stored on the server', psql("select student_number from players where name='Maka'") === '20000001');
  // play 1: three correct, cash out
  await playPlay(p, 'Maka', ['ok', 'ok', 'ok'], { cash: 'cash', tag: 'p390-play1' });
  await p.waitForSelector(resultSel); await sleep(1500);
  check('play 1: "Chocolate!" with 2 chocolates', (await p.textContent('.t-win')) === 'Chocolate!' && /earned 2 chocolates/.test(await p.textContent('.sub')), await p.textContent('.mid'));
  check('play 1: score line shows streak points 1000', /3 rounds cleared · 1000 points/.test(await p.textContent('.mid')), await p.textContent('.mid'));
  check('play 1: streak shown for the next play (x2.5)', /Streak 3 · your next play starts at ×2\.5/.test(await p.textContent('.mid')), await p.textContent('.mid'));
  check('play 1: "Play again" says 2 tries left', /Play again · 2 tries left/.test(await p.textContent('[data-act=again]')));
  await shot(p, 'p390-5-win'); await layoutOk(p, 'win 390x844');
  check('play 1: 2 chocolates owed on the server', psql("select (select coalesce(sum(chocolates),0) from attempts)") === '2');
  await noLeak(p, 'result screen');

  // live update on the OTHER tab with no refresh
  await sleep(6000);
  const feed = await B.p.textContent('#bf'), lb = await B.p.textContent('#bl');
  check('board updated live: leaderboard shows Maka, 1000, WIN ×2, streak ×2', /Maka/.test(lb) && /1000/.test(lb) && /WIN ×2/.test(lb) && /×2/.test(lb), lb);
  check('board updated live: feed shows joined / earned 2 chocolates / streak broadcast', /Maka joined/.test(feed) && /Maka earned 2 chocolates/.test(feed) && /Maka is on a 3-round streak · ×2 points/.test(feed), feed);
  await shot(B.p, 'board-1280-live'); await noLeak(B.p, 'board');

  // claim ticket
  await p.click('[data-act=claim]'); await p.waitForSelector('.ticket');
  const code = psql("select claim_code from players where name='Maka'");
  const claimTxt = await p.textContent('.ticket');
  check('claim screen: 2 chocolates + 3-digit code', /^\s*2\s*chocolates/.test(claimTxt) && claimTxt.includes(code) && /^\d{3}$/.test(code), claimTxt + ' / ' + code);
  await shot(p, 'p390-8-claim'); await layoutOk(p, 'claim 390x844'); await noLeak(p, 'claim');
  await p.click('[data-act=back]'); await p.waitForSelector(resultSel);
  await p.click('[data-act=lb]'); await p.waitForSelector('.row');
  check('leaderboard marks the current player "· you"', /· you/.test(await p.textContent('#rows')));
  await shot(p, 'p390-7-leaderboard'); await layoutOk(p, 'leaderboard 390x844'); await noLeak(p, 'leaderboard');

  // reload: same player
  await p.reload(); await p.waitForSelector('#nm');
  check('reload: same player, name read-only, no student-number box again', (await p.inputValue('#nm')) === 'Maka' && await p.locator('#sn').count() === 0);
  check('reload: still one player', psql('select count(*) from players') === '1');
  check('reload: claim link offered', await p.locator('[data-act=claim]').count() === 1);
  await shot(p, 'p390-1b-join-returning');

  // same student number on a second phone is refused
  { const X = await mk(PHONES.p390); await X.p.goto(BASE + '/'); await X.p.waitForSelector('#nm'); await X.p.fill('#nm', 'Copycat'); await X.p.fill('#sn', '20000001'); await X.p.click('#go');
    await X.p.waitForFunction(() => /already joined/.test(document.getElementById('err').textContent));
    check('same student number cannot join from a second phone', psql('select count(*) from players') === '1'); await X.c.close(); }

  // play 2: gamble accepted, then bonus round double -> bust
  setGamble(1);
  await p.click('#go');
  await playPlay(p, 'Maka', ['ok', 'ok', 'ok', 'miss'], { gamble: 'accept', cash: 'double', tag: 'p390-play2' });
  await p.waitForSelector(resultSel); await sleep(300);
  check('play 2: bust screen "Lost it all"', (await p.textContent('.t-coal')) === 'Lost it all', await p.textContent('.mid'));
  const a2 = psql("select score || '/' || chocolates || '/' || gamble_state || '/' || rounds_cleared from attempts a join players p on p.id=a.player_id where p.name='Maka' order by a.created_at desc limit 1");
  check('play 2: server recorded the gamble win and 0 chocolates (' + a2 + ')', /\/0\/won\/3$/.test(a2), a2);
  check('play 2: points on screen match the server', (await p.textContent('.mid')).includes(a2.split('/')[0] + ' points this play'), await p.textContent('.mid'));
  await shot(p, 'p390-6-bust'); await layoutOk(p, 'bust 390x844');
  // play 3: miss at once -> coal
  setGamble(0);
  await again(p);
  await playPlay(p, 'Maka', ['miss']);
  await p.waitForSelector(resultSel); await sleep(300);
  check('play 3: coal screen, 0 rounds cleared', (await p.textContent('.t-coal')) === 'Coal this time' && /0 rounds cleared · 0 points/.test(await p.textContent('.mid')), await p.textContent('.mid'));
  check('play 3: no more tries, no play-again button', await p.locator('[data-act=again]').count() === 0);
  await shot(p, 'p390-6b-coal'); await layoutOk(p, 'coal 390x844');
  const fourth = await p.evaluate(async () => { try { await rpc('start_attempt', { _device_token: LS.get('ss_token') }); return 'allowed'; } catch (e) { return e.message; } });
  check('fourth play refused by the server', /no attempts left/.test(fourth), fourth);
  await p.reload(); await p.waitForSelector('#nm');
  check('reload after 3 plays: join screen says "No tries left"', /No tries left/.test(await p.textContent('.mid')));
  check('chocolates: 2 earned in total, no pity added', psql("select (select coalesce(sum(chocolates),0) from attempts)") === '2');

  // ---------- Lia on a small phone 375x667 ----------
  setGamble(1);
  const Q = await mk(PHONES.p375, 2), q = Q.p;
  await q.goto(BASE + '/'); await q.waitForSelector('#nm');
  await shot(q, 'p375-1-join'); await layoutOk(q, 'join 375x667');
  SECRETS.add('20000002');
  await q.fill('#nm', 'Lia'); await q.fill('#sn', '20000002'); await q.press('#sn', 'Enter');
  await playPlay(q, 'Lia', ['ok', 'ok'], { gamble: 'decline', cash: 'cash', tag: 'p375-a' });   // clears 2 then misses round 3
  await q.waitForSelector(resultSel); await sleep(1500);
  check('2 rounds cleared then a miss still earns 1 chocolate', /earned 1 chocolate/.test(await q.textContent('.sub')) && (await q.textContent('.t-win')) === 'Chocolate!', await q.textContent('.mid'));
  await shot(q, 'p375-5-win'); await layoutOk(q, 'win 375x667');
  check('clear-2-then-miss: feed event type is win with 1 chocolate', psql("select count(*) from events where kind='win' and name='Lia' and amount=1") === '1');
  await again(q);
  const lopts = { gamble: 'decline', cash: 'double', tag: 'p375-b' };
  await playPlay(q, 'Lia', ['ok', 'ok', 'ok', 'wait'], lopts);
  await q.waitForSelector(resultSel); await sleep(300);
  check('bonus rounds show a pick timer', lopts.timerSeen === true);
  check('when the timer runs out the page makes a pick by itself', lopts.autoPicked === true && psql("select count(*) from rounds r join attempts a on a.id=r.attempt_id join players p on p.id=a.player_id where p.name='Lia' and r.round_no=4 and r.picked is not null") === '1');
  await shot(q, 'p375-6-bust'); await layoutOk(q, 'bust 375x667');
  await q.click('[data-act=claim]'); await q.waitForSelector('.ticket');
  await shot(q, 'p375-8-claim'); await layoutOk(q, 'claim 375x667');
  await q.click('[data-act=back]'); await q.click('[data-act=lb]'); await q.waitForSelector('.row');
  await shot(q, 'p375-7-leaderboard'); await layoutOk(q, 'leaderboard 375x667');
  // gamble lost path on the small phone
  await q.click('[data-act=back]'); await again(q);
  await playPlay(q, 'Lia', ['ok', 'miss', 'miss'], { gamble: 'accept' });
  await q.waitForSelector(resultSel); await sleep(300);
  const gl = psql("select gamble_state || '/' || score from attempts a join players p on p.id=a.player_id where p.name='Lia' order by a.created_at desc limit 1");
  check('gamble accepted then missed: play points lost (' + gl + ')', /^(lost\/0|none\/\d+)$/.test(gl), gl);
  await shot(q, 'p375-6c-coal-gamble'); await layoutOk(q, 'coal after gamble 375x667');

  // ---------- Zed: 3 misses -> pity chocolate ----------
  setGamble(0);
  const Z = await mk(PHONES.p390), z = Z.p;
  SECRETS.add('20000003');
  await z.goto(BASE + '/'); await z.waitForSelector('#nm'); await z.fill('#nm', 'Zed'); await z.fill('#sn', '20000003'); await z.click('#go');
  for (let i = 0; i < 3; i++) {
    await playPlay(z, 'Zed', ['miss']); await z.waitForSelector(resultSel); await sleep(300);
    if (i < 2) { check(`pity: play ${i + 1} of 3 miss = coal, no chocolate yet`, (await z.textContent('.t-coal')) === 'Coal this time' && await z.locator('[data-act=claim]').count() === 0); await again(z); }
  }
  check('pity: 0 in all 3 plays gives "One for trying" with a claim button', (await z.textContent('.t-win')) === 'One for trying' && await z.locator('[data-act=claim]').count() === 1, await z.textContent('.mid'));
  await shot(z, 'p390-5b-pity'); await layoutOk(z, 'pity 390x844');
  await z.click('[data-act=claim]'); await z.waitForSelector('.ticket');
  check('pity: claim ticket shows 1 chocolate', /^\s*1\s*chocolate/.test(await z.textContent('.ticket')));

  // many players: leaderboard scrolls inside its box
  for (let i = 1; i <= 12; i++) psql(`insert into players(name,device_token,student_number,claim_code) values ('Guest ${i}','tok-guest-${i}-xxxxxxxxxxxx','3000000${i % 10}${i}','${String(900 + i)}')`);
  await q.reload(); await q.waitForSelector('#nm'); await q.click('[data-act=lb]'); await q.waitForSelector('.row');
  await layoutOk(q, 'leaderboard with 16 rows 375x667');
  check('leaderboard with many rows scrolls inside its box', await q.evaluate(() => { const r = document.getElementById('rows'); return r.scrollHeight > r.clientHeight; }));
  psql("delete from players where name like 'Guest %'");

  // ---------- main screen at sizes ----------
  await B.p.reload(); await B.p.waitForSelector('.brow'); await sleep(600);
  await shot(B.p, 'board-1280-final'); await layoutOk(B.p, 'board 1280x800');
  check('board shows 8 rows without clipping', await B.p.evaluate(() => { const l = document.getElementById('bl'); return l.scrollHeight <= l.clientHeight + 1; }));
  check('board feed shows gamble / bust broadcasts', /double or nothing|risked it all|doubled/.test(await B.p.textContent('#bf')), await B.p.textContent('#bf'));
  await B.p.setViewportSize({ width: 1920, height: 1080 }); await sleep(400);
  await shot(B.p, 'board-1920'); await layoutOk(B.p, 'board 1920x1080');
  await B.p.setViewportSize({ width: 1366, height: 768 }); await sleep(300); await layoutOk(B.p, 'board 1366x768');
  await noLeak(B.p, 'board (end)');

  // ---------- chocolate desk ----------
  const D = await mk(PHONES.p390, 2), d = D.p;
  await d.goto(BASE + '/#/desk'); await d.waitForSelector('#pw');
  await shot(d, 'desk-1-login'); await layoutOk(d, 'desk login 390x844');
  await d.fill('#pw', 'wrong'); await d.click('#op');
  await d.waitForFunction(() => /Wrong password/.test(document.getElementById('err').textContent));
  check('desk: wrong password rejected, nothing stored', await d.evaluate(() => sessionStorage.getItem('ss_pw')) === null);
  await d.fill('#pw', PW); await d.click('#op'); await d.waitForSelector('.drow');
  const listTxt = await d.textContent('#dbody');
  check('desk: lists Maka (give 2), Lia (give 1) and Zed (pity, give 1)', /Maka/.test(listTxt) && /Give 2/.test(listTxt) && /Lia/.test(listTxt) && /Zed/.test(listTxt), listTxt);
  check('desk: total line', /4 chocolates to give/.test(await d.textContent('#tot')), await d.textContent('#tot'));
  await shot(d, 'desk-2-owed'); await layoutOk(d, 'desk list 390x844');
  await noLeak(d, 'desk list');
  await d.click(`[data-code="${code}"][data-act=give]`);
  await d.waitForFunction(c => !document.getElementById('dbody').textContent.includes(c + ' ·'), code);
  check('desk: Give removes Maka from the list', true);
  check('desk: gives row written (qty 2)', psql(`select sum(qty) from gives g join players p on p.id=g.player_id where p.claim_code='${code}'`) === '2');
  const again2 = await d.evaluate(async c => { try { await rpc('host_give', { _pw: deskPw(), _claim_code: c, _qty: 1 }); return 'allowed'; } catch (e) { return e.message; } }, code);
  check('desk: second Give for the same code refused', /already claimed/.test(again2), again2);
  await d.fill('#q', code); await d.waitForSelector('.dcard.r');
  const cardTxt = await d.textContent('.dcard');
  const givenAt = psql(`select to_char(g.created_at at time zone 'America/Vancouver','FMHH12:MI AM') from gives g join players p on p.id=g.player_id where p.claim_code='${code}'`);
  check('desk: search by code shows ALREADY CLAIMED with the give time', /ALREADY CLAIMED/.test(cardTxt) && /2 given at/.test(cardTxt) && cardTxt.includes(givenAt) && /Their screenshot says/.test(cardTxt), cardTxt + ' / want ' + givenAt);
  check('desk: "Do not give another chocolate" shown', /Already used\. Do not give another chocolate\./.test(await d.textContent('#dbody')));
  await shot(d, 'desk-3-claimed'); await layoutOk(d, 'desk claimed card 390x844');
  await d.fill('#q', 'Lia'); await d.waitForSelector('.dcard.g'); await shot(d, 'desk-4-owed-card');
  await d.click('[data-act=dback]'); await d.waitForSelector('.drow');
  check('desk: Back to list returns to the list', /Lia/.test(await d.textContent('#dbody')));
  await d.fill('#q', 'zzzz'); await sleep(900);
  check('desk: no match message', /No player matches/.test(await d.textContent('#dbody')));
  await d.fill('#q', ''); await d.waitForSelector('[data-act=export]');
  // jackpot killswitch
  d.on('dialog', x => x.accept());
  check('desk: jackpot switch starts ON', /ON/.test(await d.textContent('.kill')) && psql('select jackpot_enabled from game_settings') === 't');
  await shot(d, 'desk-2b-killswitch');
  await d.click('[data-act=jackpot]'); await d.waitForSelector('.tog.off');
  check('desk: killswitch turns the jackpot OFF on the server', psql('select jackpot_enabled from game_settings') === 'f');
  await d.click('[data-act=jackpot]'); await d.waitForSelector('.tog.on');
  check('desk: killswitch can turn it back ON (with a confirm)', psql('select jackpot_enabled from game_settings') === 't');
  // CSV export
  const [dl] = await Promise.all([d.waitForEvent('download'), d.click('[data-act=export]')]);
  const csvPath = `${SHOTS}/export.csv`; await dl.saveAs(csvPath);
  const csv = fs.readFileSync(csvPath, 'utf8');
  check('export: downloads a .csv named by date', /^stocking-shuffle-\d{4}-\d{2}-\d{2}\.csv$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  check('export: header row', csv.replace('﻿', '').startsWith('student_number,name,claim_code,plays,points,chocolates_earned,chocolates_given,joined_at'), csv.slice(0, 120));
  check('export: every player and their student number is in the file', ['20000001,Maka', '20000002,Lia', '20000003,Zed'].every(x => csv.includes(x)), csv);
  check('export: Maka row has 3 plays and 2 given', /20000001,Maka,\d{3},3,\d+,2,2,/.test(csv), csv);
  console.log('--- export.csv ---\n' + csv.trim() + '\n---');

  // player's claim screen now says Already claimed (it polls)
  await p.reload(); await p.waitForSelector('#nm'); await p.click('[data-act=claim]'); await p.waitForSelector('.ticket');
  check('player claim screen shows "Already claimed" after the give', /Already claimed/.test(await p.textContent('.ticket')));
  await shot(p, 'p390-8b-claim-claimed');

  const D2 = await mk(PHONES.p375, 2);
  await D2.p.goto(BASE + '/#/desk'); await D2.p.waitForSelector('#pw'); await layoutOk(D2.p, 'desk login 375x667'); await shot(D2.p, 'desk-375-login');
  await D2.p.fill('#pw', PW); await D2.p.click('#op'); await D2.p.waitForSelector('.drow'); await layoutOk(D2.p, 'desk list 375x667'); await shot(D2.p, 'desk-375-list');
  await D2.p.fill('#q', code); await D2.p.waitForSelector('.dcard'); await layoutOk(D2.p, 'desk card 375x667'); await shot(D2.p, 'desk-375-card');

  // ---------- direct API checks from the browser ----------
  const api = await d.evaluate(async () => {
    const out = {};
    for (const [k, fn, a] of [['list', 'host_list_owed', { _pw: 'nope' }], ['lookup', 'host_lookup', { _pw: 'nope', _query: 'a' }], ['give', 'host_give', { _pw: 'nope', _claim_code: '123', _qty: 1 }], ['export', 'host_export', { _pw: 'nope' }]]) {
      const r = await sb.rpc(fn, a); out[k] = { error: r.error && r.error.message, data: r.data };
    }
    for (const t of ['players', 'attempts', 'gives', 'rounds', 'events', 'host_secret']) {
      const i = await sb.from(t).insert({ name: 'hack' }); const u = await sb.from(t).update({ name: 'x' }).eq('id', 1);
      out[t] = { insert: i.error ? i.error.message : 'ALLOWED', update: u.error ? u.error.message : 'ALLOWED' };
    }
    out.readPlayers = (await sb.from('players').select('*')).error ? 'denied' : 'ALLOWED';
    out.readRounds = (await sb.from('rounds').select('*')).error ? 'denied' : 'ALLOWED';
    return out;
  });
  for (const k of ['list', 'lookup', 'give', 'export']) check(`direct call host_${k} with a bad password returns an error, not data`, /bad password/.test(api[k].error) && api[k].data == null, JSON.stringify(api[k]));
  for (const t of ['players', 'attempts', 'gives', 'rounds', 'events', 'host_secret']) check(`anon cannot write ${t} through the API`, api[t].insert !== 'ALLOWED' && api[t].update !== 'ALLOWED', JSON.stringify(api[t]));
  check('anon cannot read players (student numbers, tokens) or rounds (answers)', api.readPlayers === 'denied' && api.readRounds === 'denied', JSON.stringify([api.readPlayers, api.readRounds]));

  await browser.close();
  console.log(`\npassed: ${pass}   failed: ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
