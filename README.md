# Stocking Shuffle

A stocking slot machine for the Residence Life Holiday Extravaganza. Players follow the chocolate through a shuffle on their own phone; Maka hands out the physical chocolate at a desk.

Three screens, one page, hash routes:

| URL | Who | What |
| --- | --- | --- |
| `https://YOUR-SITE/` | players (phones) | join, play, claim ticket, leaderboard |
| `https://YOUR-SITE/#/board` | projector | live leaderboard + live feed + QR code to join |
| `https://YOUR-SITE/#/desk` | Maka's phone | who is owed chocolate, Give buttons, claim lookup, jackpot killswitch, student-number CSV export (host password) |

Files: `index.html` (the whole app, inline CSS/JS), `schema.sql` (database + all rules), `tests/` (checks), `designs/` (the approved designs and original brief).

## Deploy (about 15 minutes)

### 1. Supabase (free)

1. Create a project at <https://supabase.com> (free plan is plenty).
2. **SQL Editor → New query**, paste all of `schema.sql`, **Run**. It is safe to run twice.
3. In the same editor run this one line to set the host password (pick your own, 6+ characters):
   ```sql
   select set_host_password('your-password-here');
   ```
   The password is stored only as a bcrypt hash in the database and is checked on the server. It is not in the page or the repo.
4. **Project Settings → API**: copy the **Project URL** and the **anon public** key. (Never use the `service_role` key anywhere in this project.)
5. Check **Database → Replication** (or **Publications**): `events` and `attempts` should be in `supabase_realtime`. `schema.sql` adds them. The page also refreshes every 5 seconds as a safety net, so it still works if Realtime is off.

### 2. Put the keys in the page

Open `index.html` and fill in the two lines at the top of the script:

```js
SUPABASE_URL: 'https://xxxx.supabase.co',
SUPABASE_ANON_KEY: 'eyJ...',
```

The anon key is meant to be public. Everything it can do is limited by the database (see Security below).

### 3. Host on Vercel (free)

- Push this repo to GitHub, then on <https://vercel.com> **Add New → Project → import the repo**. Framework: **Other**. No build command. Output directory: the repo root. Deploy.
- Or from the repo folder: `npx vercel --prod`.

### 4. Before doors open

- Open `YOUR-SITE/#/board` on the projector (it shows a QR code for the join link).
- Open `YOUR-SITE/#/desk` on your phone and log in. Try one test player on your own phone first.
- **Before the event, clear the test data** (SQL editor):
  ```sql
  truncate gives, rounds, attempts, events, players restart identity cascade;
  ```

## Rules (defaults live in `schema.sql`; the desk can change the levers live)

- **3 plays per phone**, shown as 3 hearts. Each play is up to 6 rounds. A wrong pick ends the play. Rounds 1–3 are normal; rounds 4–6 are bonus rounds with a faster shuffle and a pick timer (time up = a random guess). **Round 6 is the funnel:** 45 swaps, fastest speed, a 2.5 s pick timer and decoy chocolate flashes.
- **Chocolates for one play, by rounds cleared:** 0–1 → 0, **2 → 1**, 3 → 1, 4 → 2, 5 → 3, 6 → 5. After round 3, 4 and 5 the player picks **cash out** or **double it**. A miss in a bonus round loses everything banked in that play.
- **Chocolates never add up across plays.** A player is owed their single best play (max 5). A later play only matters if it beats the earlier one, and the desk gives just the difference. No participation chocolate.
- **The bag is a hard limit** (default 45 pieces, set on the desk). Once the bag is empty, wins still score points but pay no chocolate. The board shows a live "treats left" bar that gets more urgent as the bag drains.
- **Points** (leaderboard only): base 100/200/300/500/800/1500 per round × a **streak multiplier** (×1 up to ×4, carries across plays, resets on a miss). **Points gamble:** once per play, at a random point, the player may double that play's points on the next round, or lose them.
- **Jackpot (hidden):** a player who clears all 6 rounds has a 1 in 10,000 chance of **10** chocolates instead of 5. Switch it off in the desk's Game state tab. The bag limit still applies.

### Re-calibrating during the night (desk, "Game state" tab)

The desk learns from what actually happens: how often people find the chocolate in each round and how many go for the double. From that it projects how many more chocolates the rest of the crowd will take and compares it to what is left in the bag.

- Every N chocolates handed out (default 8, changeable) the desk checks the pace. If you are **running hot** (will run out) or **too strict** (will have lots left over) a pop-up shows the burn rate and a suggested fix. **Show me** previews the old and new payouts and difficulty, **Accept** applies them, **Not now** waits for the next batch. If you are on track it stays quiet.
- The **Game state** tab shows the same numbers any time, plus the levers: payout per rounds cleared, difficulty (swaps per round), bag size, expected players and review cadence. **Suggest** fills in a recommendation; **Preview & apply** always shows the change before it goes live.
- The projection is an estimate that gets better as more people play. It is only advice; nothing changes without your tap.

To change the starting numbers, edit the defaults at the top of `schema.sql` and run it again. Speeds, peek time and pick timers are in the `CONFIG` block of `index.html`.

`node tests/sim.js` simulates how many chocolates people end up with under the default rules. Its per-round success rates are guesses about people.

## Chocolate desk

- **Who is owed** lists everyone with chocolate to give. Tap **Give N** and they disappear. Updates live.
- **Give tab. Check a claim**: type a name or the 3-digit claim code. If they are owed nothing you get the red **ALREADY CLAIMED** card with the time you gave it. A reused screenshot shows up here.
- **Game state** tab: pace, bag, levers, jackpot switch (see above).
- **Export student CSV** downloads `student_number, name, claim_code, plays, points, chocolates_earned, chocolates_given, joined_at` for every player.

## Student numbers and privacy

Collected at join for attendance and program evaluation. They are stored in the `players` table, which the public key cannot read at all. They are never displayed anywhere (not on the board, leaderboard, claim ticket or desk list) and are only returned by the password-protected export. One student number can join from one phone only. If someone swaps phones and is blocked, sort it out at the desk. After the event, export the CSV and consider wiping the data (`truncate ... players ... cascade` above), as the numbers are personal information.

## Security model

No server of our own. The browser uses the public anon key. Every table is locked: `anon` cannot insert, update, delete or even read `players`, `rounds` (the answers), `gives`, `host_secret`, `game_settings`. It can only read `attempts`, `events` and the `leaderboard` view (name, points, chocolates, streak) and call the listed functions. All writes and all host actions go through `SECURITY DEFINER` functions; host functions check the password first and error otherwise.

## Known limits (accepted for a 2-hour event)

- Clearing browser storage / a private tab = a new device token, but the same student number is refused, which closes most of that. The real fraud control is the desk: a chocolate is only paid out if the server shows it owed, and only once per claim code.
- The swap sequence is sent to the phone to animate, so a determined person could work out the answer in dev tools. The server still decides correctness. The pick timer is client-side pressure only.
- A play abandoned mid-round (tab closed) is closed by the server after 3 minutes, or when the player starts another play. Whatever they had banked counts; a mid-round abandon counts as a miss.
- Only 1000 claim codes exist (000–999), so at most 1000 players.
- Times on screen use `America/Vancouver` (`CONFIG.TZ`).

## Tests

`tests/` holds the checks that were run: `db-tests.js` (rules and security, as the `anon` role), `e2e.js` (Playwright against the real page), `mock-supabase.js` (a tiny local stand-in for the Supabase REST layer so the page can be tested without an account), `sim.js`. They need a local Postgres 16 with `schema.sql` loaded and `npm i pg @supabase/supabase-js playwright` somewhere on `NODE_PATH`. Realtime was **not** exercised locally (the page's 5-second refresh was). See the notes in the hand-over message for what has and has not been verified against a real Supabase project.
