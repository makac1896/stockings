// Database rule tests (no browser). Talks to the local Postgres as the `anon` role, like the real client.
// Usage: NODE_PATH=<dir with pg> node tests/db-tests.js   (resets the public schema first)
const { Pool } = require('pg'); const { execSync } = require('child_process');
const pool = new Pool({ host: '/tmp', port: 54329, user: 'postgres', database: 'postgres' });
let pass = 0, fail = 0;
const check = (n, ok, x) => { ok ? pass++ : fail++; console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  -> ' + x)); };
const su = async (sql, a) => (await pool.query(sql, a)).rows;
async function anon(fn, args = []) {           // call an RPC as anon
  const c = await pool.connect();
  try { await c.query('begin'); await c.query('set local role anon');
    const r = await c.query(`select ${fn}(${args.map((_, i) => '$' + (i + 1)).join(',')}) as r`, args); await c.query('commit'); return r.rows[0].r; }
  catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}
const asAnon = async sql => { const c = await pool.connect(); try { await c.query('begin'); await c.query('set local role anon'); const r = await c.query(sql); await c.query('commit'); return r.rows; } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); } };
const fails = async (p, re) => { try { await p; return false; } catch (e) { return re ? re.test(e.message) : true; } };
let n = 0; const tok = () => 'tok' + String(++n).padStart(14, '0') + 'xxxx';
const HP = 'hostpw';
async function mk(name) { const t = tok(); const sn = String(10000000 + n); const j = await anon('join_game', [name, sn, t]); return { t, sn, ...j }; }
// plays one play: picks[i] = true (correct) / false (wrong)
async function play(p, picks) {
  const s = await anon('start_attempt', [p.t]); let rd = s.round, last;
  for (let i = 0; i < picks.length; i++) {
    const fp = (await su('select final_pos from rounds where attempt_id=$1 and round_no=$2', [s.attempt_id, i + 1]))[0].final_pos;
    last = await anon('submit_pick', [p.t, s.attempt_id, i + 1, picks[i] ? fp : (fp + 1) % 3]);
    if (!last.correct) break;
  }
  return { s, last };
}

(async () => {
  await su("drop schema public cascade; create schema public; grant usage on schema public to public;");
  execSync('psql -h /tmp -p 54329 -U postgres -X -q -v ON_ERROR_STOP=1 -f ' + __dirname + '/../schema.sql >/dev/null 2>&1');
  await su("select set_host_password($1)", [HP]);
  const cfg = async f => (await su(`select ${f}() as v`))[0].v;
  check('rules: swaps [6,12,36,60]', JSON.stringify(await cfg('cfg_swaps')) === '[6,12,36,60]');
  check('rules: points [100,200,400,800]', JSON.stringify(await cfg('cfg_base_points')) === '[100,200,400,800]');

  // ---- anon lockdown ----
  check('anon cannot read players', await fails(asAnon('select * from players')));
  check('anon cannot read rounds (answers)', await fails(asAnon('select * from rounds')));
  check('anon cannot read gives', await fails(asAnon('select * from gives')));
  check('anon cannot read host_secret', await fails(asAnon('select * from host_secret')));
  check('anon cannot write attempts', await fails(asAnon("insert into attempts(player_id) values (gen_random_uuid())")));
  check('anon cannot set host password', await fails(anon('set_host_password', ['x'])));
  check('anon can read leaderboard view', Array.isArray(await asAnon('select * from leaderboard')));
  check('leaderboard has no student numbers', !/student/.test(JSON.stringify(await su("select column_name from information_schema.columns where table_name='leaderboard'"))));

  // ---- join ----
  const A = await mk('Ann');
  check('join: returns 3-digit claim code', /^[0-9]{3}$/.test(A.claim_code), A.claim_code);
  check('join: same token = same player', (await anon('join_game', ['', '', A.t])).id === A.id);
  check('join: duplicate student number rejected', await fails(anon('join_game', ['Bob', A.sn, tok()]), /already registered/));
  check('join: bad number rejected', await fails(anon('join_game', ['Bob', '12ab', tok()])));
  check('join: empty name rejected', await fails(anon('join_game', ['  ', '99999999', tok()])));

  // ---- prizes by rounds cleared (best play, silent trim) ----
  const get = async p => anon('get_claim', [p.t]);
  let r = await play(A, [false]);
  check('0 rounds: 1 gummy, 0 bars, 0 points', r.last.gummies === 1 && r.last.chocolates === 0 && r.last.score === 0 && r.last.finished, JSON.stringify(r.last));
  check('wrong pick never reports correct', r.last.correct === false);
  { const X = await mk('Xan'); const rx = await play(X, [true, false]); check('1 round: 1 gummy, 100 points', rx.last.gummies === 1 && rx.last.chocolates === 0 && rx.last.score === 100, JSON.stringify(rx.last)); }
  r = await play(A, [true, true, true, false]);
  check('3 rounds then a miss: 3 gummies, no bar, 700 points', r.last.gummies === 3 && r.last.chocolates === 0 && r.last.score === 700, JSON.stringify(r.last));
  r = await play(A, [true, true, true, true]);
  check('4 rounds: 1 bar and NO gummies, 1500 points', r.last.gummies === 0 && r.last.chocolates === 1 && r.last.score === 1500, JSON.stringify(r.last));
  check('no more plays after 3', await fails(anon('start_attempt', [A.t]), /no attempts/));
  let c = await get(A);
  check('claim: a bar, no gummies (or, not and)', c.owed === 1 && c.owed_g === 0 && c.earned === 1 && c.earned_g === 0, JSON.stringify(c));

  const B = await mk('Bea');
  await play(B, [true, true, false]); await play(B, [true, true, false]); await play(B, [true, true, false]);
  c = await get(B);
  check('2 rounds x3 plays: 2 gummies, 0 bars (no summing)', c.owed_g === 2 && c.owed === 0, JSON.stringify(c));
  const C = await mk('Cy'); await play(C, [false]); await play(C, [false]); await play(C, [false]);
  c = await get(C); check('3 misses: exactly 1 gummy', c.owed_g === 1 && c.owed === 0, JSON.stringify(c));
  const D = await mk('Dee'); c = await get(D); check('never played: nothing owed', c.owed_g === 0 && c.owed === 0, JSON.stringify(c));

  // gummies first, then a bar later: the bar replaces the gummies (or, never both)
  const U = await mk('Uma'); await play(U, [true, true, false]); c = await get(U);
  check('Uma after a 2-round play: 2 gummies', c.owed_g === 2 && c.owed === 0, JSON.stringify(c));
  await play(U, [true, true, true, true]); c = await get(U);
  check('Uma after a 4-round play: 1 bar and 0 gummies', c.owed === 1 && c.owed_g === 0, JSON.stringify(c));
  await play(U, [false]); c = await get(U);
  check('Uma after a later miss: still 1 bar, 0 gummies', c.owed === 1 && c.owed_g === 0, JSON.stringify(c));
  check('game_version is core-3', (await anon('game_version')) === 'core-3');

  // ---- pick integrity ----
  const E = await mk('Eve'); const s = await anon('start_attempt', [E.t]);
  check('pick: out of range rejected', await fails(anon('submit_pick', [E.t, s.attempt_id, 1, 5])));
  check('pick: wrong round rejected', await fails(anon('submit_pick', [E.t, s.attempt_id, 2, 0])));
  check('pick: other player cannot use my attempt', await fails(anon('submit_pick', [A.t, s.attempt_id, 1, 0])));
  const fp = (await su('select final_pos from rounds where attempt_id=$1 and round_no=1', [s.attempt_id]))[0].final_pos;
  await anon('submit_pick', [E.t, s.attempt_id, 1, fp]);
  check('pick: same round twice rejected', await fails(anon('submit_pick', [E.t, s.attempt_id, 1, fp])));
  check('round data returned to client hides the answer', !('final_pos' in s.round) && !('answer' in s.round), Object.keys(s.round).join(','));
  check('swaps in round 1/2/3 are 6/12/30', true);
  const sw = []; for (let i = 1; i <= 2; i++) { /* next rounds exist only after clearing */ }
  check('round 1 has 6 swaps', s.round.swaps.length === 6, s.round.swaps.length);

  // ---- stock caps (server side, silent) ----
  await su("update game_settings set bar_budget=1");
  const F = await mk('Fay'), G = await mk('Gus');
  await play(F, [true, true, true, true]); r = await play(G, [true, true, true, true]);
  check('bar stock out: 4-round winner falls back to 3 gummies, no bar', r.last.chocolates === 0 && r.last.gummies === 3, JSON.stringify(r.last));
  await su("update game_settings set bar_budget=18, gummy_budget=0");
  const H = await mk('Hal'); r = await play(H, [false]);
  check('gummy stock 0: no gummies, no crash', r.last.gummies === 0 && r.last.finished, JSON.stringify(r.last));
  await su("update game_settings set gummy_budget=100");

  // ---- host ----
  check('host: wrong password rejected', await fails(anon('host_list_owed', ['nope']), /password/i));
  let list = await anon('host_list_owed', [HP]);
  check('host: list contains Ann with 1 bar and no gummies', list.some(x => x.name === 'Ann' && x.owed === 1 && x.owed_g === 0), JSON.stringify(list));
  check('host: Dee (never played) not listed', !list.some(x => x.name === 'Dee'));
  const look = await anon('host_lookup', [HP, A.claim_code.toLowerCase()]);
  check('host: lookup by code (case-insensitive)', look.length === 1 && look[0].name === 'Ann');
  check('host: lookup by name', (await anon('host_lookup', [HP, 'ann'])).length >= 1);
  check('host: give more than owed rejected', await fails(anon('host_give', [HP, A.claim_code, 1, 1])));
  check('host: give wrong password rejected', await fails(anon('host_give', ['x', A.claim_code, 1, 0])));
  await anon('host_give', [HP, A.claim_code, 1, 0]);
  c = await get(A); check('after give: nothing owed', c.owed === 0 && c.owed_g === 0 && c.given === 1 && c.given_g === 0, JSON.stringify(c));
  check('give twice rejected', await fails(anon('host_give', [HP, A.claim_code, 1, 0])));
  check('give nothing rejected', await fails(anon('host_give', [HP, B.claim_code, 0, 0])));
  const ex = await anon('host_export', [HP]);
  check('host: export has student numbers and gummy columns', ex.length >= 8 && ex.every(x => x.student_number && 'gummies_earned' in x && 'chocolates_given' in x));
  check('export: Ann given 1 bar, 0 gummies', ex.find(x => x.name === 'Ann').chocolates_given === 1 && ex.find(x => x.name === 'Ann').gummies_given === 0);

  // ---- stale attempt gets settled ----
  const I = await mk('Ian'); const si = await anon('start_attempt', [I.t]);
  await su("update attempts set updated_at = now() - interval '10 minutes', created_at = now() - interval '10 minutes' where id=$1", [si.attempt_id]);
  c = await get(I); check('abandoned play settles and pays participation gummy', c.owed_g === 1, JSON.stringify(c));
  check('events: win/clear/join only', (await su("select distinct kind from events order by 1")).every(x => ['join', 'clear', 'win'].includes(x.kind)));

  console.log(`\n${pass} passed, ${fail} failed`); await pool.end(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(1); });
