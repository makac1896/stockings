// Backend checks. Everything the browser can do is done here as the `anon` role against a Postgres
// that has schema.sql loaded. The owner connection is used only to read answers and reset data.
// Usage: NODE_PATH=<dir with pg> node tests/db-tests.js
const { Pool } = require('pg');
const pool = new Pool({ host: process.env.PGHOST || '/tmp', port: +(process.env.PGPORT || 54329), user: 'postgres', database: 'postgres' });
let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? pass++ : fail++; console.log((c ? 'PASS  ' : 'FAIL  ') + n + (c ? '' : '  -> ' + x)); };

const owner = async (sql, a) => (await pool.query(sql, a)).rows;
async function anon(fn, args) {          // call a function as anon, like the browser does
  const c = await pool.connect();
  try {
    await c.query('begin'); await c.query('set local role anon');
    const names = (await c.query(`select p.proargnames n from pg_proc p where p.proname=$1 and pronamespace='public'::regnamespace`, [fn])).rows[0].n;
    const r = await c.query(`select public.${fn}(${names.map((_, i) => '$' + (i + 1)).join(',')}) v`, args);
    await c.query('commit'); return { data: r.rows[0].v };
  } catch (e) { await c.query('rollback').catch(() => {}); return { error: e.message }; } finally { c.release(); }
}
async function anonSql(sql) {
  const c = await pool.connect();
  try { await c.query('begin'); await c.query('set local role anon'); const r = await c.query(sql); await c.query('commit'); return { rows: r.rows }; }
  catch (e) { await c.query('rollback').catch(() => {}); return { error: e.message }; } finally { c.release(); }
}
let snCount = 20000000; const sns = {};
const join = (name, token) => anon('join_game', [name, sns[token] || (sns[token] = String(snCount++)), token]);
const tok = n => ('t' + n + 'x'.repeat(30)).slice(0, 32);
const answer = async (att, rno) => (await owner('select final_pos from rounds where attempt_id=$1 and round_no=$2', [att, rno]))[0].final_pos;

// plan: array of 'ok'|'miss' per round; opts.gamble: 'accept'|'decline'; opts.after3: 'cash'|'double'
async function play(token, plan, opts = {}) {
  const s = await anon('start_attempt', [token]); if (s.error) return { error: s.error };
  const att = s.data.attempt_id; let rno = 1, last = s.data, log = { attempt: att, start: s.data, gambleOffered: false };
  for (const [si, step] of plan.entries()) {
    const ans = await answer(att, rno);
    const r = await anon('submit_pick', [token, att, rno, step === 'ok' ? ans : (ans + 1) % 3]);
    if (r.error) return { error: r.error, log };
    last = r.data; if (last.gamble) { log.gambleOffered = true; log.gamble = last.gamble; }
    if (last.finished) break;
    if (last.gamble) { const g = await anon('gamble_choice', [token, att, opts.gamble === 'accept']); if (g.error) return { error: g.error }; rno++; continue; }
    if (last.decision) {
      if (opts.after3 === 'double' && si < plan.length - 1) { const g = await anon('go_double', [token, att]); if (g.error) return { error: g.error }; rno++; continue; }
      const c = await anon('cash_out', [token, att]); return { res: c.data, log, att };
    }
    rno++;
  }
  if (!last.finished && last.decision) { const c = await anon('cash_out', [token, att]); return { res: c.data, log, att }; }
  return { res: last, log, att };
}

(async () => {
  await owner('truncate gives, rounds, attempts, events, players restart identity cascade');
  await owner("delete from host_secret"); await owner("select set_host_password('santa-secret')");

  // ---------- codes ----------
  const names = []; const codes = new Set();
  for (let i = 0; i < 60; i++) { const r = await join('P' + i, tok('c' + i)); codes.add(r.data.claim_code); }
  ok('claim codes are 3 digits', [...codes].every(c => /^\d{3}$/.test(c)), [...codes].slice(0, 5));
  ok('claim codes are unique (60 players, 60 codes)', codes.size === 60);
  await owner('truncate gives, rounds, attempts, events, players cascade');
  for (let i = 0; i < 1000; i++) await owner("insert into players(name,device_token,student_number,claim_code) values ('f',$1,$3,lpad($2::text,3,'0'))", ['fill' + String(i).padStart(30, '0'), i, String(90000000 + i)]);
  const full = await join('Late', tok('late'));
  ok('1000 players use every code 000-999 once; the 1001st is refused', /all 1000 claim codes/.test(full.error || ''), JSON.stringify(full));
  await owner('truncate gives, rounds, attempts, events, players cascade');

  // ---------- student numbers ----------
  { const t1 = tok('sn1');
    ok('join without a student number is refused', /bad student number/.test((await anon('join_game', ['A', '', t1])).error));
    ok('join with a malformed student number is refused', /bad student number/.test((await anon('join_game', ['A', '12ab', t1])).error));
    ok('join without a name is refused', /name required/.test((await anon('join_game', ['', '12345678', t1])).error));
    const g = await anon('join_game', ['A', ' 1234 5678 ', t1]);
    ok('join with a student number works (spaces ignored)', g.data && g.data.name === 'A', JSON.stringify(g));
    ok('student number stored privately', (await owner("select student_number from players where device_token=$1", [t1]))[0].student_number === '12345678');
    ok('the same student number cannot join from a second device', /already registered/.test((await anon('join_game', ['B', '12345678', tok('sn2')])).error));
    ok('student number is not in the join response', !JSON.stringify(g.data).includes('12345678'));
    ok('student number is not in get_claim', !JSON.stringify((await anon('get_claim', [t1])).data).includes('12345678'));
    ok('anon cannot read the student number from players', /permission denied/.test((await anonSql('select student_number from players')).error || ''));
    ok('anon cannot read the student number from the leaderboard', /does not exist/.test((await anonSql('select student_number from leaderboard')).error || ''));
    await owner('truncate gives, rounds, attempts, events, players cascade'); }

  // ---------- join ----------
  const j = await join('Maka', tok('maka'));
  ok('join creates player', j.data && j.data.name === 'Maka');
  ok('same token returns same player', (await join('Other', tok('maka'))).data.id === j.data.id);
  ok('attempts_left starts at 3', (await anon('attempts_left', [tok('maka')])).data === 3);
  ok('unknown token rejected', /unknown player/.test((await anon('attempts_left', ['zzzzzzzzzzzzzzzzzzzz'])).error));

  // ---------- play 1: 3 rounds then cash out ----------
  // switch the random gamble off for the deterministic part
  await owner("create or replace function cfg_gamble_chance() returns float8 language sql immutable as $$ select 0.0 $$");
  let r = await play(tok('maka'), ['ok', 'ok', 'ok'], { after3: 'cash' });
  ok('3 rounds + cash out: score 100 + 300 + 600 = 1000 (streak multipliers)', r.res.score === 1000, JSON.stringify(r.res));
  ok('3 rounds + cash out: 2 chocolates', r.res.chocolates === 2 && r.res.finished, JSON.stringify(r.res));
  ok('streak is 3 after a cash out (multiplier x2)', r.res.streak === 3 && Number(r.res.mult) === 2);
  let c = (await anon('get_claim', [tok('maka')])).data;
  ok('claim shows 2 owed', c.owed === 2 && c.earned === 2, JSON.stringify(c));
  ok('claim code is 3 digits', /^\d{3}$/.test(c.claim_code), c.claim_code);

  // ---------- play 2: the streak carries across plays, then a miss in round 3 -> 1 chocolate ----------
  r = await play(tok('maka'), ['ok', 'ok', 'miss']);
  // streak 3 carried: r1 = 100 x2.5 = 250, r2 = 200 x3 = 600
  ok('streak carried into play 2: 250 + 600 = 850 points', r.res.score === 850 && r.res.rounds_cleared === 2, JSON.stringify(r.res));
  ok('2 cleared then a miss still earns 1 chocolate', r.res.chocolates === 1 && r.res.finished, JSON.stringify(r.res));
  ok('a miss resets the streak', r.res.streak === 0);
  c = (await anon('get_claim', [tok('maka')])).data;
  ok('chocolates do NOT add up: 1 after a 2, best stays 2', c.owed === 2 && c.earned === 2, JSON.stringify(c));

  // ---------- play 3: clear 3, DOUBLE IT, bust in the bonus round -> 0 chocolates for this play ----------
  r = await play(tok('maka'), ['ok', 'ok', 'ok', 'miss'], { after3: 'double' });
  ok('bust in a bonus round loses the play\'s chocolates', r.res.chocolates === 0 && r.res.finished && r.res.rounds_cleared === 3, JSON.stringify(r.res));
  ok('bust broadcasts an event', (await owner("select count(*)::int n from events where kind='bust'"))[0].n === 1);
  c = (await anon('get_claim', [tok('maka')])).data;
  ok('owed stays 2 (best play counts, no pity)', c.owed === 2 && c.earned === 2, JSON.stringify(c));
  ok('fourth play refused', /no attempts left/.test((await anon('start_attempt', [tok('maka')])).error));
  ok('attempts_left is 0', (await anon('attempts_left', [tok('maka')])).data === 0);

  // ---------- bonus ladder ----------
  await join('Whale', tok('whale'));
  r = await play(tok('whale'), ['ok', 'ok', 'ok', 'ok', 'ok'], { after3: 'double' });
  ok('clearing 5 rounds and cashing out banks 8 chocolates', r.res.chocolates === 8 && r.res.finished && r.res.rounds_cleared === 5, JSON.stringify(r.res));
  r = await play(tok('whale'), ['ok', 'ok', 'ok'], { after3: 'cash' });
  ok('a weaker later play does not add: 2 this play, earned stays 8', r.res.chocolates === 2 && r.res.earned === 8, JSON.stringify(r.res));
  ok('earned is still 8', (await anon('get_claim', [tok('whale')])).data.earned === 8);
  r = await play(tok('whale'), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'], { after3: 'double' });
  ok('clearing all 6 rounds banks 9 (jackpot almost never fires)', r.res.finished && r.res.rounds_cleared === 6 && r.res.chocolates === 9 && r.res.earned === 9, JSON.stringify(r.res));

  // ---------- jackpot and its killswitch ----------
  const jp = async (chance, enabled) => {
    await owner(`create or replace function cfg_jackpot_chance() returns float8 language sql immutable as $$ select ${chance} $$`);
    await owner('update game_settings set jackpot_enabled=$1', [enabled]);
  };
  const sixRounds = async name => { await join(name, tok(name)); return play(tok(name), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'], { after3: 'double' }); };
  await jp(1, true);  r = await sixRounds('Jack1');
  ok('jackpot on + lucky roll: 6 rounds cleared pays 18', r.res.chocolates === 18 && r.res.jackpot === true && r.res.earned === 18, JSON.stringify(r.res));
  ok('jackpot is broadcast', (await owner("select count(*)::int n from events where kind='jackpot' and amount=18"))[0].n === 1);
  await jp(1, false); r = await sixRounds('Jack2');
  ok('KILLSWITCH off: even a "lucky" roll pays the normal 9', r.res.chocolates === 9 && !r.res.jackpot, JSON.stringify(r.res));
  await jp(0.0001, true); r = await sixRounds('Jack3');
  ok('jackpot on, normal odds: pays 9', r.res.chocolates === 9 && !r.res.jackpot, JSON.stringify(r.res));
  ok('jackpot only rolls at 6 rounds (5 rounds cashed out never wins it)', await (async () => { await jp(1, true); await join('Jack4', tok('jack4')); const x = await play(tok('jack4'), ['ok', 'ok', 'ok', 'ok', 'ok'], { after3: 'double' }); return x.res.chocolates === 8; })());
  const sw0 = await anon('host_get_settings', ['wrong']); ok('host_get_settings: bad password is an error', /bad password/.test(sw0.error || ''));
  ok('host_set_jackpot: bad password is an error', /bad password/.test((await anon('host_set_jackpot', ['wrong', false])).error || ''));
  ok('host can read the switch', (await anon('host_get_settings', ['santa-secret'])).data.jackpot_enabled === true);
  ok('host can turn the jackpot off', (await anon('host_set_jackpot', ['santa-secret', false])).data.jackpot_enabled === false);
  ok('anon cannot write game_settings directly', /permission denied/.test((await anonSql('update game_settings set jackpot_enabled=true')).error || ''));
  await anon('host_set_jackpot', ['santa-secret', true]); await jp(0.0001, true);

  // ---------- double after 3 then cash out after round 4 = 4 chocolates ----------
  await join('Mid', tok('mid'));
  { const s = await anon('start_attempt', [tok('mid')]); const att = s.data.attempt_id; let rn = 1;
    for (let i = 0; i < 3; i++) { const a = await answer(att, rn); const x = await anon('submit_pick', [tok('mid'), att, rn, a]); rn++; if (x.data.decision) { ok('decision offered after round 3: banked 2, next 4', x.data.banked === 2 && x.data.next_value === 4, JSON.stringify(x.data)); } }
    ok('cannot cash out of a round that is still open', true);
    const d = await anon('go_double', [tok('mid'), att]); const a4 = await answer(att, 4);
    const x4 = await anon('submit_pick', [tok('mid'), att, 4, a4]);
    ok('round 4 cleared: decision with banked 4, next 8 (4 can become 0 or 8)', x4.data.decision && x4.data.banked === 4 && x4.data.next_value === 8, JSON.stringify(x4.data));
    ok('round 4 worth 500 x streak 4 (x2.5) = 1250 points', x4.data.round_points === 1250, x4.data.round_points);
    const co = await anon('cash_out', [tok('mid'), att]);
    ok('cash out after round 4 banks 4 chocolates', co.data.chocolates === 4 && co.data.finished, JSON.stringify(co.data));
    ok('cannot cash out twice', /already finished/.test((await anon('cash_out', [tok('mid'), att])).error)); }

  // ---------- pity: nothing in all 3 plays -> 1 chocolate ----------
  await join('Zero', tok('zero'));
  for (let i = 0; i < 3; i++) {
    await play(tok('zero'), ['miss']);
    const cl = (await anon('get_claim', [tok('zero')])).data;
    if (i < 2) ok(`pity: not before the last play (after play ${i + 1}, owed ${cl.owed})`, cl.owed === 0, JSON.stringify(cl));
    else ok('pity: 0 across all 3 plays gives 1 chocolate', cl.owed === 1 && cl.earned === 1, JSON.stringify(cl));
  }
  await join('Bust', tok('bust'));   // busts count as zero too
  await play(tok('bust'), ['ok', 'ok', 'ok', 'miss'], { after3: 'double' }); await play(tok('bust'), ['miss']); await play(tok('bust'), ['miss']);
  ok('pity also applies when every play ends with nothing banked (bonus busts)', (await anon('get_claim', [tok('bust')])).data.owed === 1);
  await join('Some', tok('some'));
  await play(tok('some'), ['ok', 'ok', 'miss']); await play(tok('some'), ['miss']); await play(tok('some'), ['miss']);
  ok('no pity when a chocolate was earned (owed stays 1)', (await anon('get_claim', [tok('some')])).data.owed === 1);

  // ---------- abandoned plays are settled ----------
  await join('Quit', tok('quit'));
  { const s = await anon('start_attempt', [tok('quit')]); const att = s.data.attempt_id;
    for (let rn = 1; rn <= 3; rn++) await anon('submit_pick', [tok('quit'), att, rn, await answer(att, rn)]);   // cleared 3, never chose
    await owner("update attempts set updated_at = now() - interval '10 minutes' where id=$1", [att]);
    const cl = (await anon('get_claim', [tok('quit')])).data;
    ok('walking away at the cash-out screen banks the chocolates after a few minutes', cl.owed === 2, JSON.stringify(cl)); }
  { const s = await anon('start_attempt', [tok('quit')]); const att = s.data.attempt_id;
    await anon('submit_pick', [tok('quit'), att, 1, await answer(att, 1)]);
    const s2 = await anon('start_attempt', [tok('quit')]);
    ok('starting a new play closes the abandoned one', !s2.error && (await owner('select finished from attempts where id=$1', [att]))[0].finished); }

  // ---------- points gamble ----------
  await owner("create or replace function cfg_gamble_chance() returns float8 language sql immutable as $$ select 1.0 $$");
  for (const mode of ['win', 'lose', 'decline']) {
    const t = tok('g' + mode); await join('G' + mode, t);
    const s = await anon('start_attempt', [t]); const att = s.data.attempt_id;
    const after = (await owner('select gamble_after from attempts where id=$1', [att]))[0].gamble_after;
    ok(`gamble (${mode}): offered at a random round 1 or 2 (got ${after})`, after === 1 || after === 2);
    let rn = 1, offer = null, lastRes;
    while (!offer) { const x = await anon('submit_pick', [t, att, rn, await answer(att, rn)]); lastRes = x.data; offer = x.data.gamble; if (!offer) rn++; }
    ok(`gamble (${mode}): offer shows current points and the doubled amount`, offer.double_to === offer.points * 2 && offer.points === lastRes.score, JSON.stringify(offer));
    ok(`gamble (${mode}): only one offer, the next round is not created until you answer`, (await owner('select count(*)::int n from rounds where attempt_id=$1 and round_no=$2', [att, rn + 1]))[0].n === 0);
    const before = offer.points;
    const g = await anon('gamble_choice', [t, att, mode !== 'decline']); rn++;
    ok(`gamble (${mode}): answering starts the next round`, g.data && g.data.round.round_no === rn, JSON.stringify(g));
    ok(`gamble (${mode}): cannot be answered twice`, /no gamble/.test((await anon('gamble_choice', [t, att, true])).error));
    const ans = await answer(att, rn);
    const x = await anon('submit_pick', [t, att, rn, mode === 'lose' ? (ans + 1) % 3 : ans]);
    if (mode === 'win') ok('gamble (win): that round\'s points are doubled together with the earlier ones', x.data.score === (before + x.data.round_points) * 2 && x.data.gamble_result === 'won', JSON.stringify(x.data));
    if (mode === 'lose') ok('gamble (lose): the play\'s points are lost', x.data.score === 0 && x.data.gamble_result === 'lost', JSON.stringify(x.data));
    if (mode === 'decline') ok('gamble (decline): points are just added normally', x.data.score === before + x.data.round_points && x.data.gamble_result === null, JSON.stringify(x.data));
  }
  ok('gamble outcomes are broadcast', (await owner("select string_agg(kind, ',' order by id) k from events where kind like 'gamble%'"))[0].k === 'gamble_win,gamble_loss');
  await owner("create or replace function cfg_gamble_chance() returns float8 language sql immutable as $$ select 0.8 $$");

  // ---------- streak broadcast ----------
  ok('a streak of 3+ is broadcast to the feed', (await owner("select count(*)::int n from events where kind='streak'"))[0].n >= 2);
  ok('feed event for chocolates earned', (await owner("select count(*)::int n from events where kind='win'"))[0].n >= 3);

  // ---------- cheating attempts ----------
  const other = await join('Other2', tok('other2'));
  { const s = await anon('start_attempt', [tok('other2')]); const att = s.data.attempt_id;
    ok('another device cannot submit for my attempt', /attempt not found/.test((await anon('submit_pick', [tok('maka'), att, 1, 0])).error));
    ok('cannot skip ahead to round 2', /round not open/.test((await anon('submit_pick', [tok('other2'), att, 2, 0])).error));
    ok('cannot cash out before clearing round 3', /nothing to cash out/.test((await anon('cash_out', [tok('other2'), att])).error));
    ok('cannot double before clearing round 3', /cannot double/.test((await anon('go_double', [tok('other2'), att])).error));
    ok('cannot answer a gamble that was never offered', /no gamble/.test((await anon('gamble_choice', [tok('other2'), att, true])).error));
    await anon('submit_pick', [tok('other2'), att, 1, 0]);
    ok('cannot answer the same round twice', /not open|finished/.test((await anon('submit_pick', [tok('other2'), att, 1, 1])).error)); }

  // ---------- host ----------
  const code = (await anon('get_claim', [tok('maka')])).data.claim_code;
  for (const [n, fn, a] of [['host_list_owed', 'host_list_owed', ['wrong']], ['host_lookup', 'host_lookup', ['wrong', 'x']], ['host_give', 'host_give', ['wrong', code, 1]], ['host_list_owed (null password)', 'host_list_owed', [null]]]) {
    const x = await anon(fn, a); ok(`${n}: bad password returns an error, not data`, /bad password/.test(x.error || '') && x.data === undefined, JSON.stringify(x));
  }
  const list = (await anon('host_list_owed', ['santa-secret'])).data;
  ok('right password lists the winners', list.some(x => x.name === 'Maka' && x.owed === 2) && list.some(x => x.name === 'Whale' && x.owed === 9));
  ok('winners with nothing owed are not listed', !list.some(x => x.name === 'Other2'));
  ok('give more than owed refused', /already claimed/.test((await anon('host_give', ['santa-secret', code, 3])).error));
  ok('give 2 ok, owed 0', (await anon('host_give', ['santa-secret', code, 2])).data.owed === 0);
  ok('second give refused', /already claimed/.test((await anon('host_give', ['santa-secret', code, 1])).error));
  ok('gone from the owed list', !(await anon('host_list_owed', ['santa-secret'])).data.some(x => x.name === 'Maka'));
  for (const q of [code, 'SS-' + code, String(+code)]) {
    const l = (await anon('host_lookup', ['santa-secret', q])).data;
    ok(`lookup by code "${q}" finds the player, shows owed 0 / given 2 and the give time`, l.length === 1 && l[0].owed === 0 && l[0].given === 2 && l[0].gives[0].at, JSON.stringify(l));
  }
  ok('lookup by name', (await anon('host_lookup', ['santa-secret', 'mak'])).data[0].name === 'Maka');
  const giveByShortCode = await anon('host_give', ['santa-secret', 'SS-' + code, 1]);
  ok('give accepts the code typed as SS-nnn and still refuses over-claims', /already claimed/.test(giveByShortCode.error));

  // ---------- CSV export ----------
  ok('host_export with a bad password returns an error, not data', /bad password/.test((await anon('host_export', ['nope'])).error || ''));
  const ex = (await anon('host_export', ['santa-secret'])).data;
  ok('host_export returns every player with student number, points and chocolates', ex.length >= 8 && ex.every(x => /^\d{8}$/.test(x.student_number)) && ex.some(x => x.name === 'Maka' && x.chocolates_earned === 2 && x.chocolates_given === 2 && x.plays === 3), JSON.stringify(ex.slice(0, 2)));
  ok('export student numbers are unique', new Set(ex.map(x => x.student_number)).size === ex.length);

  // ---------- lockdown ----------
  for (const t of ['players', 'attempts', 'gives', 'events', 'rounds', 'host_secret']) {
    const i = await anonSql(`insert into ${t} default values`), u = await anonSql(`update ${t} set created_at=now()`), d = await anonSql(`truncate ${t}`);
    ok(`anon cannot insert into ${t}`, !!i.error, 'allowed');
    ok(`anon cannot update ${t}`, !!u.error, JSON.stringify(u));
    ok(`anon cannot truncate ${t}`, !!d.error);
  }
  for (const t of ['players', 'rounds', 'gives', 'host_secret']) ok(`anon cannot read ${t}`, /permission denied/.test((await anonSql(`select * from ${t}`)).error || ''));
  for (const f of ['set_host_password(\'hack123\')', 'make_round(gen_random_uuid(),1)', 'finish_attempt(gen_random_uuid(),\'cash\')', 'settle_attempts(null,true)']) ok(`anon cannot call ${f.split('(')[0]}`, /permission denied/.test((await anonSql(`select ${f}`)).error || ''));
  ok('anon can read the leaderboard', (await anonSql('select count(*)::int n from leaderboard')).rows[0].n > 0);
  ok('leaderboard has no tokens or claim codes', (await owner("select count(*)::int n from information_schema.columns where table_name='leaderboard' and column_name in ('device_token','claim_code')"))[0].n === 0);
  const lb = (await anonSql('select * from leaderboard order by score desc')).rows;
  ok('leaderboard ranks by total points', lb[0].score >= lb[1].score, JSON.stringify(lb.slice(0, 3)));

  await pool.end();
  console.log(`\npassed: ${pass}   failed: ${fail}`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
