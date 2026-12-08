-- =====================================================================================
-- Stocking Shuffle: database + all game rules. Run the whole file in the Supabase SQL editor.
-- It is safe to run again (it never deletes player data).
-- Afterwards set the host password:  select set_host_password('your password');
--
-- THE GAME
--   * A player joins with a name and a student number (the number is never shown anywhere).
--   * 3 plays per phone (3 hearts). Each play is up to 3 rounds. The chocolate sits in a stocking, the
--     stockings shuffle, the player taps where it is. A wrong pick ends the play.
--   * Prizes for one play, by rounds cleared:
--         0 or 1 rounds -> 1 gummy (thank you for playing)
--         2 rounds      -> 2 gummies
--         3 rounds      -> 2 gummies + 1 chocolate bar   (round 3 is the hard one)
--   * A player is owed their single BEST play. Prizes never add up across plays.
--   * Points (leaderboard only): 100 / 200 / 400 for each round cleared, added up over all plays.
--   * The stock is a hard limit (game_settings below). Once a prize type is gone, nobody gets more of it.
--   * Claim codes are unique 3-digit numbers. The host hands out the prizes at the desk.
--   * Student numbers are stored in players (which the browser cannot read) and only leave through host_export.
--
-- To change the rules edit the cfg_* functions and game_settings defaults below and run the file again.
-- =====================================================================================

set check_function_bodies = off;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- game rules
create or replace function cfg_swaps()          returns int[] language sql immutable as $$ select array[6, 12, 36, 60] $$;
create or replace function cfg_base_points()    returns int[] language sql immutable as $$ select array[100, 200, 400, 800] $$;
create or replace function cfg_gummy_ladder()   returns int[] language sql immutable as $$ select array[1, 1, 2, 3, 0] $$;   -- by rounds cleared 0..4 (a bar OR gummies, never both)
create or replace function cfg_bar_ladder()     returns int[] language sql immutable as $$ select array[0, 0, 0, 0, 1] $$;   -- by rounds cleared 0..4
create or replace function cfg_max_attempts()   returns int  language sql immutable as $$ select 3 $$;
create or replace function cfg_stale()          returns interval language sql immutable as $$ select interval '3 minutes' $$;

-- ---------------------------------------------------------------- tables
create table if not exists players (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  device_token   text not null unique,
  student_number text unique,
  claim_code     text not null unique,
  streak         int  not null default 0,
  created_at     timestamptz not null default now()
);
alter table players add column if not exists student_number text unique;

create table if not exists attempts (
  id             uuid primary key default gen_random_uuid(),
  player_id      uuid not null references players(id),
  rounds_cleared int  not null default 0,
  score          int  not null default 0,
  chocolates     int  not null default 0,   -- chocolate bars won in this play (set when it ends)
  gummies        int  not null default 0,   -- gummies won in this play
  finished       boolean not null default false,
  stock_cut      boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  finished_at    timestamptz
);
alter table attempts add column if not exists gummies int not null default 0;
alter table attempts add column if not exists stock_cut boolean not null default false;
create index if not exists attempts_player_idx on attempts(player_id);

-- Server-side state of each round. Never readable by the browser, so the answer stays on the server.
create table if not exists rounds (
  attempt_id uuid not null references attempts(id),
  round_no   int  not null,
  start_pos  int  not null,
  swaps      jsonb not null,
  final_pos  int  not null,
  picked     int,
  primary key (attempt_id, round_no)
);

create table if not exists gives (
  id          bigserial primary key,
  player_id   uuid not null references players(id),
  qty         int  not null default 0,   -- chocolate bars handed over
  qty_gummies int  not null default 0,   -- gummies handed over
  created_at  timestamptz not null default now()
);
alter table gives add column if not exists qty_gummies int not null default 0;
alter table gives drop constraint if exists gives_qty_check;
alter table gives drop constraint if exists gives_something_check;
alter table gives add constraint gives_something_check check (qty >= 0 and qty_gummies >= 0 and qty + qty_gummies > 0);

-- Live feed rows (also what wakes up the main screen through Realtime).
create table if not exists events (
  id         bigserial primary key,
  kind       text not null,
  name       text not null,
  rounds     int,
  amount     numeric,
  created_at timestamptz not null default now()
);
alter table events drop constraint if exists events_kind_check;

create table if not exists host_secret (
  id      int primary key default 1 check (id = 1),
  pw_hash text not null
);

-- How much candy there is. The game never hands out more than this, and never tells the players.
create table if not exists game_settings (
  id           int primary key default 1 check (id = 1),
  bar_budget   int not null default 18,
  gummy_budget int not null default 100
);
alter table game_settings add column if not exists bar_budget int not null default 18;
alter table game_settings add column if not exists gummy_budget int not null default 100;
insert into game_settings(id) values (1) on conflict (id) do nothing;

-- ---------------------------------------------------------------- old versions of this project (safe if absent)
drop function if exists gamble_choice(text, uuid, boolean);
drop function if exists cash_out(text, uuid);
drop function if exists go_double(text, uuid);
drop function if exists host_game_stats(text);
drop function if exists host_set_rules(text, int[], int[], numeric, int, int, int, int);
drop function if exists host_set_rules(text, int[], numeric, int, int, int);
drop function if exists host_snooze_review(text);
drop function if exists host_set_candy(text, int);
drop function if exists host_get_settings(text);
drop function if exists host_set_jackpot(text, boolean);
drop function if exists host_give(text, text, int);
drop function if exists candy_left();
drop function if exists finish_attempt(uuid, text);

-- ---------------------------------------------------------------- helpers (not callable by the browser)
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

-- What a player is owed = their best finished play (most bars, then most gummies). Never a running sum.
-- Anyone who finished at least one play is owed at least 1 gummy for taking part.
create or replace function bars_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$
  select coalesce((select max(chocolates) from attempts where player_id = _player and finished), 0)::int $$;
create or replace function gummies_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$
  select case when bars_of(_player) > 0 then 0
              when exists (select 1 from attempts where player_id = _player and finished)
              then greatest(coalesce((select max(gummies) from attempts where player_id = _player and finished and chocolates = bars_of(_player)), 0), 1)
              else 0 end $$;
create or replace function bars_owed() returns int
language sql stable set search_path = public, extensions as $$ select coalesce(sum(bars_of(id)), 0)::int from players $$;
create or replace function gummies_owed() returns int
language sql stable set search_path = public, extensions as $$ select coalesce(sum(gummies_of(id)), 0)::int from players $$;

create or replace function given_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$ select coalesce(sum(qty), 0)::int from gives where player_id = _player $$;
create or replace function given_g_of(_player uuid) returns int
language sql stable set search_path = public, extensions as $$ select coalesce(sum(qty_gummies), 0)::int from gives where player_id = _player $$;
create or replace function latest_win_of(_player uuid) returns timestamptz
language sql stable set search_path = public, extensions as $$
  select coalesce((select max(finished_at) from attempts where player_id = _player and finished and (chocolates > 0 or gummies > 1)),
                  (select max(finished_at) from attempts where player_id = _player)) $$;

-- best prize after a new play (nb bars, ng gummies) joins the player's earlier best (pb, pg)
create or replace function merge_best(pb int, pg int, nb int, ng int) returns int[]
language sql immutable as $$
  select case when nb > pb then array[nb, 0]                                      -- a bar replaces any gummies
              when pb > 0  then array[pb, 0]                                      -- already a bar winner: gummies never come back
              else array[0, greatest(pg, ng, 1)] end $$;

-- Ends a play and works out its prize. The stock is a hard limit: only what is NEW (above the player's
-- best so far) uses it. Players are never told when something runs out.
create or replace function finish_attempt(_attempt uuid) returns void
language plpgsql set search_path = public, extensions as $$
declare a attempts; p players; c int; nb int; ng int; pb int; pg int; m int[]; lb int; lg int; cut boolean := false;
begin
  select * into a from attempts where id = _attempt for update;
  if a.finished then return; end if;
  select * into p from players where id = a.player_id;
  c := a.rounds_cleared;
  nb := (cfg_bar_ladder())[c + 1]; ng := (cfg_gummy_ladder())[c + 1];
  pb := bars_of(a.player_id); pg := gummies_of(a.player_id);
  lb := greatest((select bar_budget from game_settings where id = 1) - bars_owed(), 0);
  lg := greatest((select gummy_budget from game_settings where id = 1) - gummies_owed(), 0);
  m := merge_best(pb, pg, nb, ng);
  -- bars gone: the top winner gets 3 gummies instead of nothing
  if m[1] - pb > lb then nb := pb + lb; cut := true; if nb = 0 then ng := (cfg_gummy_ladder())[4]; end if; m := merge_best(pb, pg, nb, ng); end if;
  if m[2] - pg > lg then ng := pg + lg; cut := true; m := merge_best(pb, pg, nb, ng); if m[2] - pg > lg then m := array[m[1], pg + lg]; end if; end if;
  update attempts set finished = true, finished_at = now(), updated_at = now(), chocolates = nb, gummies = ng, stock_cut = cut where id = a.id;
  if c >= 2 and (m[1] > pb or m[2] > pg) then
    insert into events(kind, name, amount, rounds) values ('win', p.name, m[1] - pb, m[2] - pg);
  elsif c >= 1 then
    insert into events(kind, name, rounds) values ('clear', p.name, c);
  end if;
end $$;

-- Closes plays that were abandoned (page closed). They count as a miss.
create or replace function settle_attempts(_player uuid, _force boolean) returns void
language plpgsql set search_path = public, extensions as $$
declare a record;
begin
  for a in select id from attempts
           where not finished and (_player is null or player_id = _player)
             and (_force or updated_at < now() - cfg_stale())
  loop
    perform finish_attempt(a.id);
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
    'chocolates', a.chocolates, 'gummies', a.gummies,
    'earned', bars_of(p.id), 'earned_g', gummies_of(p.id),
    'attempts_left', greatest(cfg_max_attempts() - (select count(*) from attempts where player_id = p.id), 0));
end $$;


-- ---------------------------------------------------------------- version probe (the page refuses to run against a different version)
create or replace function game_version() returns text language sql immutable as $$ select 'core-3' $$;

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
  insert into attempts(player_id) values (p.id) returning id into a;
  return jsonb_build_object(
    'attempt_id', a, 'attempt_no', used + 1,
    'attempts_left', cfg_max_attempts() - used - 1,
    'round', make_round(a, 1));
end $$;

create or replace function submit_pick(_device_token text, _attempt_id uuid, _round_no int, _pick int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  p players; a attempts; r rounds;
  last_round int := array_length(cfg_swaps(), 1);
  correct boolean; pts int := 0; nxt jsonb := null;
begin
  p := player_by_token(_device_token);
  perform 1 from players where id = p.id for update;
  select * into a from attempts where id = _attempt_id and player_id = p.id for update;
  if not found then raise exception 'attempt not found'; end if;
  if a.finished then raise exception 'attempt already finished'; end if;
  if _pick is null or _pick not between 0 and 2 then raise exception 'bad pick'; end if;
  select * into r from rounds where attempt_id = a.id and round_no = _round_no;
  if not found or r.picked is not null then raise exception 'round not open'; end if;

  update rounds set picked = _pick where attempt_id = a.id and round_no = _round_no;
  correct := (_pick = r.final_pos);

  if correct then
    pts := (cfg_base_points())[_round_no];
    update attempts set rounds_cleared = _round_no, score = score + pts, updated_at = now() where id = a.id;
    if _round_no = last_round then perform finish_attempt(a.id);
    else nxt := make_round(a.id, _round_no + 1); end if;
  else
    perform finish_attempt(a.id);
  end if;

  return attempt_state(a.id) || jsonb_build_object(
    'correct', correct, 'final_pos', r.final_pos, 'picked', _pick, 'round_points', pts, 'next_round', nxt);
end $$;

create or replace function get_claim(_device_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; e int; g int; eg int; gg int;
begin
  p := player_by_token(_device_token);
  perform settle_attempts(p.id, false);
  e := bars_of(p.id); g := given_of(p.id); eg := gummies_of(p.id); gg := given_g_of(p.id);
  return jsonb_build_object(
    'name', p.name, 'claim_code', p.claim_code,
    'earned', e, 'given', g, 'owed', greatest(e - g, 0),
    'earned_g', eg, 'given_g', gg, 'owed_g', greatest(eg - gg, 0),
    'latest_win_at', latest_win_of(p.id));
end $$;

-- ---------------------------------------------------------------- host functions (host password required)
create or replace function host_list_owed(_pw text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform host_check(_pw);
  perform settle_attempts(null, false);
  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.latest_win_at) from (
      select p.id, p.name, p.claim_code,
             greatest(bars_of(p.id) - given_of(p.id), 0) as owed,
             greatest(gummies_of(p.id) - given_g_of(p.id), 0) as owed_g,
             latest_win_of(p.id) as latest_win_at
      from players p
      where bars_of(p.id) - given_of(p.id) > 0 or gummies_of(p.id) - given_g_of(p.id) > 0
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
             bars_of(p.id) as earned, given_of(p.id) as given, greatest(bars_of(p.id) - given_of(p.id), 0) as owed,
             gummies_of(p.id) as earned_g, given_g_of(p.id) as given_g, greatest(gummies_of(p.id) - given_g_of(p.id), 0) as owed_g,
             latest_win_of(p.id) as latest_win_at,
             coalesce((select jsonb_agg(jsonb_build_object('qty', g.qty, 'qty_g', g.qty_gummies, 'at', g.created_at) order by g.created_at)
                       from gives g where g.player_id = p.id), '[]'::jsonb) as gives
      from players p
      where p.claim_code = norm_code(q)
         or p.name ilike '%' || replace(replace(q, '%', ''), '_', '') || '%'
      order by p.name
      limit 20
    ) t), '[]'::jsonb);
end $$;

-- Hands over what is owed: _bars chocolate bars and _gummies gummies. Refuses to give more than is owed.
create or replace function host_give(_pw text, _claim_code text, _bars int, _gummies int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare p players; ob int; og int;
begin
  perform host_check(_pw);
  select * into p from players where claim_code = norm_code(_claim_code) for update;
  if not found then raise exception 'unknown claim code'; end if;
  _bars := coalesce(_bars, 0); _gummies := coalesce(_gummies, 0);
  if _bars < 0 or _gummies < 0 or _bars + _gummies < 1 then raise exception 'bad quantity'; end if;
  perform settle_attempts(p.id, false);
  ob := bars_of(p.id) - given_of(p.id); og := gummies_of(p.id) - given_g_of(p.id);
  if _bars > ob or _gummies > og then raise exception 'already claimed: only % bars and % gummies owed', greatest(ob, 0), greatest(og, 0); end if;
  insert into gives(player_id, qty, qty_gummies) values (p.id, _bars, _gummies);
  return jsonb_build_object('name', p.name, 'claim_code', p.claim_code, 'owed', ob - _bars, 'owed_g', og - _gummies);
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
             gummies_of(p.id) as gummies_earned, given_g_of(p.id) as gummies_given,
             bars_of(p.id) as chocolates_earned, given_of(p.id) as chocolates_given,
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
-- Exposes only name / total points / chocolate bars won. No device tokens, no claim codes, no student numbers.
drop view if exists leaderboard;
create view leaderboard as
  select p.id, p.name,
         coalesce(sum(a.score), 0)::int as score,
         coalesce(max(a.chocolates) filter (where a.finished), 0)::int as chocolates,
         p.created_at
  from players p left join attempts a on a.player_id = p.id
  group by p.id
  order by coalesce(sum(a.score), 0) desc, coalesce(max(a.chocolates) filter (where a.finished), 0) desc, p.created_at asc;

-- ---------------------------------------------------------------- security
-- Everything is locked down; the browser only gets SELECT on three read-only things
-- and EXECUTE on the functions it needs.
alter table players       enable row level security;
alter table attempts      enable row level security;
alter table rounds        enable row level security;
alter table gives         enable row level security;
alter table events        enable row level security;
alter table host_secret   enable row level security;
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
  submit_pick(text, uuid, int, int), get_claim(text),
  host_list_owed(text), host_lookup(text, text), host_give(text, text, int, int), host_export(text),
  game_version()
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
