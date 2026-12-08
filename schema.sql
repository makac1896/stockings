-- Stocking Shuffle: database schema for Supabase (Postgres).
-- Paste this whole file into the Supabase SQL editor and run it.
-- Afterwards set the host password (see README):  select set_host_password('your password');
--
-- RULES (all in the cfg_* functions just below, change them there before the event):
--   * 3 plays ("attempts") per device. Each play is up to 6 rounds; a wrong pick ends the play.
--     Rounds 1-3 are the normal rounds, rounds 4-6 are bonus rounds that get brutally fast.
--   * Chocolates banked for a play by rounds cleared: 0-1 = 0, 2 = 1, 3 = 2, 4 = 4, 5 = 8, 6 = 9.
--     Easy to get 1, very hard to get 9: the shape is heavily skewed, not a bell curve.
--   * After clearing round 3, 4 or 5 the player chooses: CASH OUT what is banked, or go for the next
--     round. A miss in a bonus round loses everything banked in that play (4 can become 0, or 8).
--   * Hard cap of 9 chocolates per player (a player's chocolates = their BEST single play, never a sum), and a floor of 1: a player who finishes all 3 plays with
--     nothing gets 1 for taking part.
--   * Points per correct pick = base points for the round x streak multiplier (points only, never
--     chocolates). The streak counts consecutive correct picks across plays and resets on a miss.
--   * POINTS GAMBLE: once per play, at a random moment after round 1 or 2, the player is offered
--     "double this play's points or lose them" on the very next round. Points only.
--   * JACKPOT: reaching 5 has a hidden 1 in 10,000 chance to pay 10 instead. The host can switch it
--     off from the chocolate desk (game_settings.jackpot_enabled) if candy runs low.
--   * Claim codes are unique 3-digit numbers, 000 to 999.
--   * Student numbers are collected at join for attendance. They are stored in players (which the browser
--     cannot read), are never shown anywhere, and only leave through host_export (host password).
--     One student number can only be registered on one device.

-- functions below read tables that are created further down, so do not validate bodies at creation time
set check_function_bodies = off;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- game rules
-- swap counts per round: the base numbers below times the host's difficulty lever
create or replace function cfg_swaps()        returns int[] language sql stable as $$
  select array(select greatest(2, round(b * (select swap_scale from game_settings where id = 1)))::int
               from unnest(array[6, 10, 14, 18, 24, 45]) with ordinality t(b, i) order by i) $$;
create or replace function cfg_base_points()  returns int[] language sql immutable as $$ select array[100, 200, 300, 500, 800, 1500] $$;
-- chocolates banked after N rounds cleared in a play: index 1 = 0 rounds ... index 7 = 6 rounds
create or replace function cfg_ladder()       returns int[] language sql stable as $$ select coalesce((select ladder from game_settings where id = 1), array[0, 0, 1, 1, 2, 3, 5]) $$;
create or replace function cfg_normal_rounds() returns int  language sql immutable as $$ select 3 $$;
create or replace function cfg_max_attempts() returns int  language sql immutable as $$ select 3 $$;
create or replace function cfg_player_cap()   returns int  language sql immutable as $$ select 5 $$;
create or replace function cfg_jackpot_chance() returns float8 language sql immutable as $$ select 0.0001 $$;
create or replace function cfg_jackpot_prize() returns int  language sql immutable as $$ select 10 $$;
create or replace function cfg_gamble_chance() returns float8 language sql immutable as $$ select 0.8 $$;
create or replace function cfg_stale()        returns interval language sql immutable as $$ select interval '3 minutes' $$;
-- streak multiplier: 1 -> x1, 2 -> x1.5, 3 -> x2, ... capped at 7+ -> x4
create or replace function mult_of(_streak int) returns numeric language sql immutable as $$
  select case when _streak <= 1 then 1::numeric else 1 + 0.5 * (least(_streak, 7) - 1) end $$;
create or replace function ladder_of(_cleared int) returns int language sql stable as $$
  select (cfg_ladder())[_cleared + 1] $$;

-- ---------------------------------------------------------------- tables
create table if not exists players (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  device_token text not null unique,
  student_number text not null unique,   -- private: attendance / program evaluation, host export only
  claim_code   text not null unique,
  streak       int  not null default 0,
  created_at   timestamptz not null default now()
);

create table if not exists attempts (
  id             uuid primary key default gen_random_uuid(),
  player_id      uuid not null references players(id),
  rounds_cleared int  not null default 0,
  score          int  not null default 0,
  chocolates     int  not null default 0,   -- set when the play ends
  finished       boolean not null default false,
  gamble_after   int,                            -- round (1 or 2) after which the points gamble is offered, null = never
  gamble_state   text not null default 'none',   -- none | offered | active | won | lost
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  finished_at    timestamptz,
  stock_cut      boolean not null default false  -- true when the bag ran out and chocolates were trimmed
);
alter table attempts add column if not exists stock_cut boolean not null default false;
create index if not exists attempts_player_idx on attempts(player_id);

-- Server-side state of each round. Never readable by anon, so the answer stays on the server.
create table if not exists rounds (
  attempt_id uuid not null references attempts(id),
  round_no   int  not null,
  start_pos  int  not null,
  swaps      jsonb not null,
  final_pos  int  not null,
  picked     int,
  primary key (attempt_id, round_no)
);

-- One row per Give tap at the chocolate desk.
create table if not exists gives (
  id         bigserial primary key,
  player_id  uuid not null references players(id),
  qty        int  not null check (qty > 0),
  created_at timestamptz not null default now()
);

-- Live feed rows (also what wakes up the main screen through Realtime).
create table if not exists events (
  id         bigserial primary key,
  kind       text not null check (kind in ('join', 'clear', 'win', 'streak', 'bust', 'gamble_win', 'gamble_loss', 'jackpot', 'soldout')),
  name       text not null,
  rounds     int,        -- clear: rounds cleared; streak: streak length
  amount     numeric,    -- win/bust: chocolates; streak: multiplier; gamble_*: points
  created_at timestamptz not null default now()
);

alter table events drop constraint if exists events_kind_check;
alter table events add constraint events_kind_check check (kind in ('join', 'clear', 'win', 'streak', 'bust', 'gamble_win', 'gamble_loss', 'jackpot', 'soldout'));

-- Single row holding the bcrypt hash of the host password.
create table if not exists host_secret (
  id      int primary key default 1 check (id = 1),
  pw_hash text not null
);

-- Host-controlled switches (the jackpot killswitch lives here).
create table if not exists game_settings (
  id              int primary key default 1 check (id = 1),
  jackpot_enabled boolean not null default true,
  candy_budget    int not null default 45 check (candy_budget >= 0)   -- pieces in the bag the game may hand out
);
alter table game_settings add column if not exists candy_budget int not null default 45;
alter table game_settings add column if not exists ladder int[] not null default '{0,0,1,1,2,3,5}';   -- chocolates for 0..6 rounds cleared in a play
alter table game_settings add column if not exists swap_scale numeric not null default 1;              -- difficulty: multiplies every round's swap count
alter table game_settings add column if not exists expected_players int not null default 50;
alter table game_settings add column if not exists review_every int not null default 8;                -- suggest a re-calibration every N chocolates handed out
alter table game_settings add column if not exists last_review_owed int not null default 0;
insert into game_settings(id) values (1) on conflict (id) do nothing;

-- ---------------------------------------------------------------- helpers (not callable by anon)
-- Unique 3-digit code 000-999.
create or replace function make_claim_code() returns text
language plpgsql set search_path = public, extensions as $$
declare code text; tries int := 0;
begin
  loop
    code := lpad(floor(random() * 1000)::int::text, 3, '0');
    exit when not exists (select 1 from players where claim_code = code);
    tries := tries + 1;
    if tries > 400 then
      select lpad(n::text, 3, '0') into code from generate_series(0, 999) n
        where not exists (select 1 from players where claim_code = lpad(n::text, 3, '0')) limit 1;
      if code is null then raise exception 'all 1000 claim codes are used'; end if;
      exit;
    end if;
  end loop;
  return code;
end $$;

-- Accepts "472", "47", "SS-472" and returns the 3-digit code (or the trimmed text if it is not numeric).
create or replace function norm_code(_q text) returns text
language sql immutable as $$
  select case when regexp_replace(upper(btrim(coalesce(_q, ''))), '^SS-?', '') ~ '^[0-9]{1,3}$'
              then lpad(regexp_replace(upper(btrim(coalesce(_q, ''))), '^SS-?', ''), 3, '0')
              else btrim(coalesce(_q, '')) end $$;

-- Builds one round: random start position, a list of [a, b] swaps, and where the chocolate ends up.
create or replace function make_round(_attempt uuid, _round int) returns jsonb
language plpgsql set search_path = public, extensions as $$
declare
  n int := (cfg_swaps())[_round];
  start_pos int := floor(random() * 3)::int;
  pos int := start_pos;
  swaps jsonb := '[]'::jsonb;
  a int; b int; la int := -1; lb int := -1;
begin
  for i in 1..n loop
    loop
      a := floor(random() * 3)::int;
      b := floor(random() * 3)::int;
      exit when a <> b and not (least(a, b) = la and greatest(a, b) = lb); -- no immediate undo
    end loop;
    la := least(a, b); lb := greatest(a, b);
    swaps := swaps || jsonb_build_array(jsonb_build_array(a, b));
    if pos = a then pos := b; elsif pos = b then pos := a; end if;
  end loop;
  insert into rounds(attempt_id, round_no, start_pos, swaps, final_pos)
    values (_attempt, _round, start_pos, swaps, pos);
  return jsonb_build_object('round_no', _round, 'start_pos', start_pos, 'swaps', swaps);
end $$;

create or replace function player_by_token(_token text) returns players
language plpgsql stable set search_path = public, extensions as $$
declare p players;
begin
  select * into p from players where device_token = _token;
  if not found then raise exception 'unknown player'; end if;
  return p;
end $$;

-- No participation floor any more (the bag is small). Kept as a function so the API shape does not change.
create or replace function pity_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$ select 0 $$;

-- Pieces owed so far = each player's best single play, summed. The bag's size is game_settings.candy_budget.
create or replace function candy_owed() returns int
language sql stable set search_path = public, extensions as $$
  select coalesce(sum(m), 0)::int from (select max(chocolates) m from attempts group by player_id) x $$;

create or replace function earned_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$
  select coalesce((select max(chocolates) from attempts where player_id = _player), 0)::int + pity_of(_player);  -- best single play, NOT a running sum
$$;

create or replace function given_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$
  select coalesce(sum(qty), 0)::int from gives where player_id = _player;
$$;

create or replace function latest_win_of(_player uuid) returns timestamptz
language sql stable set search_path = public, extensions as $$
  select coalesce(
    (select max(finished_at) from attempts where player_id = _player and chocolates > 0),
    (select max(finished_at) from attempts where player_id = _player));
$$;

-- Ends a play. _mode 'miss' = wrong pick (or walked away mid round), 'cash' = banked what it had.
create or replace function finish_attempt(_attempt uuid, _mode text) returns void
language plpgsql set search_path = public, extensions as $$
declare a attempts; p players; c int; raw int; got int; had int; bust boolean := false; jack boolean := false; left_ int; cut boolean := false;
begin
  select * into a from attempts where id = _attempt for update;
  if a.finished then return; end if;
  select * into p from players where id = a.player_id;
  c := a.rounds_cleared;
  if _mode = 'miss' then
    if c >= cfg_normal_rounds() then raw := 0; bust := true; else raw := ladder_of(c); end if;
  else
    raw := ladder_of(c);
  end if;
  had := coalesce((select max(chocolates) from attempts where player_id = a.player_id and id <> a.id), 0);  -- best earlier play
  got := least(raw, cfg_player_cap());                                                       -- chocolates never add up across plays
  if _mode = 'cash' and c >= array_length(cfg_swaps(), 1)
     and (select jackpot_enabled from game_settings where id = 1) and random() < cfg_jackpot_chance() then
    got := cfg_jackpot_prize();                    -- the hidden jackpot: ignores the per-player cap
  end if;
  -- the bag is a hard limit: only the part of a win that is NEW (above the player's best so far) uses stock
  left_ := greatest((select candy_budget from game_settings where id = 1) - candy_owed(), 0);
  if got > had and got - had > left_ then got := had + left_; cut := true; end if;
  jack := got > cfg_player_cap();
  update attempts set finished = true, finished_at = now(), updated_at = now(), chocolates = got, stock_cut = cut where id = a.id;
  if candy_owed() >= (select candy_budget from game_settings where id = 1) and not exists (select 1 from events where kind = 'soldout') then
    insert into events(kind, name) values ('soldout', 'Santa');
  end if;
  if _mode = 'miss' then update players set streak = 0 where id = p.id; end if;
  if jack then
    insert into events(kind, name, amount) values ('jackpot', p.name, got);
  elsif bust then
    insert into events(kind, name, amount) values ('bust', p.name, ladder_of(c));
  elsif got > had and got > 0 then
    insert into events(kind, name, amount) values ('win', p.name, got);
  elsif c >= 1 then
    insert into events(kind, name, rounds) values ('clear', p.name, c);
  end if;
end $$;

-- Closes plays that were abandoned (page closed). Mid-round = a miss, waiting at cash-out = cash out.
create or replace function settle_attempts(_player uuid, _force boolean) returns void
language plpgsql set search_path = public, extensions as $$
declare a record;
begin
  for a in select id from attempts
           where not finished and (_player is null or player_id = _player)
             and (_force or updated_at < now() - cfg_stale())
  loop
    if exists (select 1 from rounds where attempt_id = a.id and picked is null) then
      perform finish_attempt(a.id, 'miss');
    else
      perform finish_attempt(a.id, 'cash');
    end if;
  end loop;
end $$;

create or replace function host_check(_pw text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare ok boolean;
begin
  select pw_hash = extensions.crypt(coalesce(_pw, ''), pw_hash) into ok from host_secret where id = 1;
  if ok is distinct from true then
    perform pg_sleep(0.4); -- slows down password guessing
    raise exception 'bad password' using errcode = '28000';
  end if;
end $$;

create or replace function attempt_state(_attempt uuid) returns jsonb
language plpgsql set search_path = public, extensions as $$
declare a attempts; p players;
begin
  select * into a from attempts where id = _attempt;
  select * into p from players where id = a.player_id;
  return jsonb_build_object(
    'score', a.score, 'rounds_cleared', a.rounds_cleared, 'finished', a.finished,
    'chocolates', a.chocolates, 'jackpot', a.chocolates > cfg_player_cap(), 'gamble_state', a.gamble_state, 'streak', p.streak, 'mult', mult_of(p.streak),
    'pity', 0, 'stock_cut', a.stock_cut,
    'earned', earned_of(p.id),
    'attempts_left', greatest(cfg_max_attempts() - (select count(*) from attempts where player_id = p.id), 0));
end $$;

-- ---------------------------------------------------------------- player functions
create or replace function join_game(_name text, _student_number text, _device_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; nm text := left(btrim(coalesce(_name, '')), 20); sn text := regexp_replace(coalesce(_student_number, ''), '\s', '', 'g');
begin
  if length(coalesce(_device_token, '')) < 16 then raise exception 'bad device token'; end if;
  select * into p from players where device_token = _device_token;
  if not found then
    if nm = '' then raise exception 'name required'; end if;
    if sn !~ '^[0-9]{6,10}$' then raise exception 'bad student number'; end if;
    if exists (select 1 from players where student_number = sn) then
      raise exception 'student number already registered';
    end if;
    insert into players(name, device_token, student_number, claim_code)
      values (nm, _device_token, sn, make_claim_code()) returning * into p;
    insert into events(kind, name) values ('join', p.name);
  end if;
  return jsonb_build_object('id', p.id, 'name', p.name, 'claim_code', p.claim_code);
end $$;

create or replace function attempts_left(_device_token text) returns int
language plpgsql security definer set search_path = public, extensions as $$
declare p players;
begin
  p := player_by_token(_device_token);
  perform settle_attempts(p.id, false);
  return greatest(cfg_max_attempts() - (select count(*) from attempts where player_id = p.id), 0);
end $$;

create or replace function start_attempt(_device_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; a uuid; used int;
begin
  p := player_by_token(_device_token);
  perform 1 from players where id = p.id for update; -- serialise double taps
  perform settle_attempts(p.id, true);                -- an abandoned play is closed first
  select count(*) into used from attempts where player_id = p.id;
  if used >= cfg_max_attempts() then raise exception 'no attempts left'; end if;
  select * into p from players where id = p.id;
  insert into attempts(player_id, gamble_after)
    values (p.id, case when random() < cfg_gamble_chance() then 1 + floor(random() * 2)::int else null end)
    returning id into a;
  return jsonb_build_object(
    'attempt_id', a, 'attempt_no', used + 1,
    'attempts_left', cfg_max_attempts() - used - 1,
    'streak', p.streak, 'mult', mult_of(p.streak),
    'round', make_round(a, 1));
end $$;

create or replace function submit_pick(_device_token text, _attempt_id uuid, _round_no int, _pick int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  p players; a attempts; r rounds;
  last_round int := array_length(cfg_swaps(), 1);
  correct boolean; pts int := 0; st int; m numeric;
  nxt jsonb := null; decision boolean := false; gamble jsonb := null;
  gres text := null; gpts int := 0;
begin
  p := player_by_token(_device_token);
  perform 1 from players where id = p.id for update;
  select * into p from players where id = p.id;
  select * into a from attempts where id = _attempt_id and player_id = p.id for update;
  if not found then raise exception 'attempt not found'; end if;
  if a.finished then raise exception 'attempt already finished'; end if;
  if _pick is null or _pick not between 0 and 2 then raise exception 'bad pick'; end if;
  select * into r from rounds where attempt_id = a.id and round_no = _round_no;
  if not found or r.picked is not null then raise exception 'round not open'; end if;

  update rounds set picked = _pick where attempt_id = a.id and round_no = _round_no;
  correct := (_pick = r.final_pos);

  if correct then
    st := p.streak + 1; m := mult_of(st);
    pts := round((cfg_base_points())[_round_no] * m)::int;
    update players set streak = st where id = p.id;
    update attempts set rounds_cleared = _round_no, score = score + pts, updated_at = now() where id = a.id;
    if a.gamble_state = 'active' then            -- the gamble round was cleared: points double
      gpts := a.score + pts;
      update attempts set score = score * 2, gamble_state = 'won' where id = a.id;
      insert into events(kind, name, amount) values ('gamble_win', p.name, gpts * 2);
      gres := 'won';
    end if;
    if st >= 3 then insert into events(kind, name, rounds, amount) values ('streak', p.name, st, m); end if;
    if _round_no = last_round then
      perform finish_attempt(a.id, 'cash');
    elsif _round_no >= cfg_normal_rounds() then
      decision := true;                          -- chocolate cash out / double it
    elsif a.gamble_state = 'none' and a.gamble_after = _round_no then
      update attempts set gamble_state = 'offered' where id = a.id;
      select score into gpts from attempts where id = a.id;
      gamble := jsonb_build_object('points', gpts, 'double_to', gpts * 2);
    else
      nxt := make_round(a.id, _round_no + 1);
    end if;
  else
    if a.gamble_state = 'active' then            -- the gamble round was missed: the play's points are lost
      insert into events(kind, name, amount) values ('gamble_loss', p.name, a.score);
      gpts := a.score;
      update attempts set score = 0, gamble_state = 'lost' where id = a.id;
      gres := 'lost';
    end if;
    perform finish_attempt(a.id, 'miss');
  end if;

  return attempt_state(a.id) || jsonb_build_object(
    'correct', correct, 'final_pos', r.final_pos, 'picked', _pick, 'round_points', pts,
    'decision', decision, 'gamble', gamble, 'gamble_result', gres, 'gamble_points', gpts,
    'banked', ladder_of(case when correct then _round_no else a.rounds_cleared end),
    'next_value', case when decision then ladder_of(_round_no + 1) else null end,
    'next_round', nxt);
end $$;

-- Answer to the points gamble offer. accept = true: the next round is double-or-nothing for points.
create or replace function gamble_choice(_device_token text, _attempt_id uuid, _accept boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; a attempts;
begin
  p := player_by_token(_device_token);
  select * into a from attempts where id = _attempt_id and player_id = p.id for update;
  if not found then raise exception 'attempt not found'; end if;
  if a.finished or a.gamble_state <> 'offered' then raise exception 'no gamble on offer'; end if;
  update attempts set gamble_state = case when _accept then 'active' else 'none' end,
         gamble_after = case when _accept then gamble_after else null end, updated_at = now()
   where id = a.id;
  return jsonb_build_object('round', make_round(a.id, a.rounds_cleared + 1), 'accepted', _accept);
end $$;

-- After round 3 or 4: bank what you have.
create or replace function cash_out(_device_token text, _attempt_id uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; a attempts;
begin
  p := player_by_token(_device_token);
  select * into a from attempts where id = _attempt_id and player_id = p.id for update;
  if not found then raise exception 'attempt not found'; end if;
  if a.finished then raise exception 'attempt already finished'; end if;
  if a.rounds_cleared < cfg_normal_rounds() or exists (select 1 from rounds where attempt_id = a.id and picked is null) then
    raise exception 'nothing to cash out yet';
  end if;
  perform finish_attempt(a.id, 'cash');
  return attempt_state(a.id) || jsonb_build_object('banked', ladder_of(a.rounds_cleared));
end $$;

-- After round 3 or 4: risk it all for the next, much harder, bonus round.
create or replace function go_double(_device_token text, _attempt_id uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; a attempts;
begin
  p := player_by_token(_device_token);
  select * into a from attempts where id = _attempt_id and player_id = p.id for update;
  if not found then raise exception 'attempt not found'; end if;
  if a.finished then raise exception 'attempt already finished'; end if;
  if a.rounds_cleared < cfg_normal_rounds() or a.rounds_cleared >= array_length(cfg_swaps(), 1)
     or exists (select 1 from rounds where attempt_id = a.id and picked is null) then
    raise exception 'cannot double now';
  end if;
  update attempts set updated_at = now() where id = a.id;
  return jsonb_build_object('round', make_round(a.id, a.rounds_cleared + 1));
end $$;

create or replace function get_claim(_device_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; e int; g int;
begin
  p := player_by_token(_device_token);
  perform settle_attempts(p.id, false);
  e := earned_of(p.id); g := given_of(p.id);
  return jsonb_build_object(
    'name', p.name, 'claim_code', p.claim_code,
    'earned', e, 'given', g, 'owed', greatest(e - g, 0),
    'streak', p.streak,
    'latest_win_at', latest_win_of(p.id));
end $$;

-- ---------------------------------------------------------------- host functions
create or replace function host_list_owed(_pw text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  perform settle_attempts(null, false);
  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.latest_win_at) from (
      select p.id, p.name, p.claim_code,
             earned_of(p.id) - given_of(p.id) as owed,
             latest_win_of(p.id) as latest_win_at
      from players p
      where earned_of(p.id) - given_of(p.id) > 0
    ) t), '[]'::jsonb);
end $$;

create or replace function host_lookup(_pw text, _query text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare q text := btrim(coalesce(_query, ''));
begin
  perform host_check(_pw);
  perform settle_attempts(null, false);
  if q = '' then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.name) from (
      select p.id, p.name, p.claim_code,
             earned_of(p.id) as earned,
             given_of(p.id) as given,
             greatest(earned_of(p.id) - given_of(p.id), 0) as owed,
             latest_win_of(p.id) as latest_win_at,
             coalesce((select jsonb_agg(jsonb_build_object('qty', g.qty, 'at', g.created_at) order by g.created_at)
                       from gives g where g.player_id = p.id), '[]'::jsonb) as gives
      from players p
      where p.claim_code = norm_code(q)
         or p.name ilike '%' || replace(replace(q, '%', ''), '_', '') || '%'
      order by p.name
      limit 20
    ) t), '[]'::jsonb);
end $$;

create or replace function host_give(_pw text, _claim_code text, _qty int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; owed int;
begin
  perform host_check(_pw);
  select * into p from players where claim_code = norm_code(_claim_code) for update;
  if not found then raise exception 'unknown claim code'; end if;
  if _qty is null or _qty < 1 then raise exception 'bad quantity'; end if;
  perform settle_attempts(p.id, false);
  owed := earned_of(p.id) - given_of(p.id);
  if _qty > owed then raise exception 'already claimed: only % owed', greatest(owed, 0); end if;
  insert into gives(player_id, qty) values (p.id, _qty);
  return jsonb_build_object('name', p.name, 'claim_code', p.claim_code, 'owed', owed - _qty);
end $$;

-- Settings + live game state (chocolate desk, host password required).
create or replace function host_get_settings(_pw text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  return (select jsonb_build_object('jackpot_enabled', jackpot_enabled, 'candy_budget', candy_budget, 'candy_left', greatest(candy_budget - candy_owed(), 0),
            'ladder', to_jsonb(ladder), 'swap_scale', swap_scale, 'expected_players', expected_players, 'review_every', review_every,
            'last_review_owed', last_review_owed, 'owed', candy_owed()) from game_settings where id = 1);
end $$;

-- Everything the desk needs to judge the pace of the game: counts, per-round clear rates, how many go for the double.
create or replace function host_game_stats(_pw text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare s jsonb; rr jsonb; dec jsonb; dist jsonb;
begin
  perform host_check(_pw);
  s := host_get_settings(_pw);
  select coalesce(jsonb_agg(jsonb_build_object('r', g.r, 'reached', coalesce(x.reached, 0), 'correct', coalesce(x.correct, 0)) order by g.r), '[]') into rr
    from generate_series(1, 6) g(r)
    left join (select round_no, count(*) filter (where picked is not null) reached, count(*) filter (where picked = final_pos) correct from rounds group by round_no) x on x.round_no = g.r;
  select coalesce(jsonb_agg(jsonb_build_object('after', g.r, 'offered', coalesce(o.n, 0), 'continued', coalesce(c.n, 0)) order by g.r), '[]') into dec
    from generate_series(3, 5) g(r)
    left join (select round_no, count(*) n from rounds where picked = final_pos group by round_no) o on o.round_no = g.r
    left join (select round_no - 1 r, count(*) n from rounds group by round_no) c on c.r = g.r;
  select coalesce(jsonb_object_agg(k, n), '{}') into dist from (select m::text k, count(*) n from (select coalesce(max(a.chocolates), 0) m from players p left join attempts a on a.player_id = p.id group by p.id) z group by m) y;
  return s || jsonb_build_object(
    'players', (select count(*) from players),
    'plays', (select count(*) from attempts where finished),
    'plays_started', (select count(*) from attempts),
    'given', (select coalesce(sum(qty), 0) from gives),
    'first_join', (select min(created_at) from players),
    'rounds', rr, 'decisions', dec, 'dist', dist);
end $$;

-- Apply new rules in one go (the desk previews them first). Validated here, never trusted from the page.
create or replace function host_set_rules(_pw text, _ladder int[], _swap_scale numeric, _budget int, _expected int, _review_every int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare i int;
begin
  perform host_check(_pw);
  if _ladder is null or array_length(_ladder, 1) <> 7 or _ladder[1] <> 0 or _ladder[2] <> 0 then raise exception 'bad ladder'; end if;
  for i in 1..7 loop
    if _ladder[i] < 0 or _ladder[i] > cfg_player_cap() or (i > 1 and _ladder[i] < _ladder[i - 1]) then raise exception 'bad ladder'; end if;
  end loop;
  if _swap_scale is null or _swap_scale < 0.7 or _swap_scale > 2 then raise exception 'bad difficulty'; end if;
  if _budget is null or _budget < 0 or _budget > 1000 or _expected is null or _expected < 1 or _expected > 1000 or _review_every is null or _review_every < 1 or _review_every > 100 then raise exception 'bad number'; end if;
  update game_settings set ladder = _ladder, swap_scale = _swap_scale, candy_budget = _budget, expected_players = _expected,
    review_every = _review_every, last_review_owed = candy_owed() where id = 1;
  return host_get_settings(_pw);
end $$;

-- "Not now": do not nag again until another review_every chocolates have gone out.
create or replace function host_snooze_review(_pw text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  update game_settings set last_review_owed = candy_owed() where id = 1;
  return host_get_settings(_pw);
end $$;

-- Public, harmless: how big the bag is and how much is left (for the projector bar).
create or replace function candy_left() returns jsonb
language sql stable security definer set search_path = public, extensions as $$
  select jsonb_build_object('total', candy_budget, 'left', greatest(candy_budget - candy_owed(), 0)) from game_settings where id = 1 $$;

create or replace function host_set_candy(_pw text, _total int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  if _total is null or _total < 0 or _total > 1000 then raise exception 'bad number'; end if;
  update game_settings set candy_budget = _total where id = 1;
  return candy_left();
end $$;

create or replace function host_set_jackpot(_pw text, _enabled boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  update game_settings set jackpot_enabled = coalesce(_enabled, true) where id = 1;
  return (select jsonb_build_object('jackpot_enabled', jackpot_enabled) from game_settings where id = 1);
end $$;

-- Everything for the end-of-night CSV (attendance + program evaluation). Host password required.
create or replace function host_export(_pw text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  perform settle_attempts(null, true);
  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.joined_at) from (
      select p.student_number, p.name, p.claim_code,
             (select count(*) from attempts a where a.player_id = p.id)::int as plays,
             coalesce((select sum(score) from attempts a where a.player_id = p.id), 0)::int as points,
             earned_of(p.id) as chocolates_earned,
             given_of(p.id) as chocolates_given,
             p.created_at as joined_at
      from players p
    ) t), '[]'::jsonb);
end $$;

-- Run by you in the SQL editor (not callable from the browser): select set_host_password('...');
create or replace function set_host_password(_pw text) returns text
language plpgsql security definer set search_path = public, extensions as $$
begin
  if length(coalesce(_pw, '')) < 6 then raise exception 'use at least 6 characters'; end if;
  insert into host_secret(id, pw_hash) values (1, extensions.crypt(_pw, extensions.gen_salt('bf')))
    on conflict (id) do update set pw_hash = excluded.pw_hash;
  return 'host password set';
end $$;

-- ---------------------------------------------------------------- leaderboard view
-- Exposes only name / total points / chocolates / current streak. No device tokens, no claim codes.
drop view if exists leaderboard;
create view leaderboard as
  select p.id, p.name,
         coalesce(sum(a.score), 0)::int as score,
         coalesce(max(a.chocolates), 0)::int as chocolates,
         p.streak,
         p.created_at
  from players p left join attempts a on a.player_id = p.id
  group by p.id
  order by coalesce(sum(a.score), 0) desc, coalesce(max(a.chocolates), 0) desc, p.created_at asc;

-- ---------------------------------------------------------------- security
-- Everything is locked down; the browser only gets SELECT on three read-only things
-- and EXECUTE on the functions it needs.
alter table players     enable row level security;
alter table attempts    enable row level security;
alter table rounds      enable row level security;
alter table gives       enable row level security;
alter table events      enable row level security;
alter table host_secret enable row level security;
alter table game_settings enable row level security;

drop policy if exists anon_read_attempts on attempts;
create policy anon_read_attempts on attempts for select to anon, authenticated using (true);
drop policy if exists anon_read_events on events;
create policy anon_read_events on events for select to anon, authenticated using (true);

revoke all on all tables    in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from public, anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;

grant usage on schema public to anon, authenticated;
grant select on attempts, events, leaderboard to anon, authenticated;
grant execute on function
  join_game(text, text, text), attempts_left(text), start_attempt(text),
  submit_pick(text, uuid, int, int), gamble_choice(text, uuid, boolean), cash_out(text, uuid), go_double(text, uuid), get_claim(text),
  host_list_owed(text), host_lookup(text, text), host_give(text, text, int), host_export(text), host_get_settings(text), host_set_jackpot(text, boolean), host_set_candy(text, int), candy_left(), host_game_stats(text), host_set_rules(text, int[], numeric, int, int, int), host_snooze_review(text)
  to anon, authenticated;

-- ---------------------------------------------------------------- realtime
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'events') then
      alter publication supabase_realtime add table public.events;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'attempts') then
      alter publication supabase_realtime add table public.attempts;
    end if;
  end if;
end $$;
