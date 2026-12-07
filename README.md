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

1. Create a project at <https://supabase.com> (free plan is plenty). DB Password: 2vaEBz95sWb.4$g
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

## Rules (all in `schema.sql`, top of the file)

- **3 plays per phone.** Each play is up to 6 rounds. A wrong pick ends the play. Rounds 1–3 are normal; rounds 4–6 are bonus rounds with a faster shuffle and a pick timer (time up = a random guess). **Round 6 is the funnel:** 45 swaps (50% more than before), the fastest speed, a 2.5 s pick timer, and decoy chocolate flashes over wrong stockings mid-shuffle.
- **Chocolates banked by rounds cleared in a play:** 0–1 → 0, **2 → 1**, 3 → 2, 4 → 4, 5 → 8, 6 → 9.
- After round 3, 4 and 5 the player chooses **cash out** or **double it** (go for the next round). A miss in a bonus round **loses everything banked in that play** (4 can become 0, or 8).
- **Chocolates do not add up across plays.** A player is owed their single BEST play. A later play only matters if it beats the earlier one (the desk gives just the difference). Cap 9.
- **Floor 1:** a player who finishes all 3 plays with nothing gets 1 for taking part.
- **Points** (leaderboard only, never chocolates): base 100/200/300/500/800/1500 per round × a **streak multiplier** (×1, ×1.5, ×2 … up to ×4). The streak carries across plays and resets on a miss. The streak is animated on the player's phone and broadcast to the live feed.
- **Points gamble:** once per play, at a random point after round 1 or 2, the player may double that play's points on the next round, or lose them.
- **Jackpot (hidden):** a player who clears all 6 rounds has a 1 in 10,000 chance of **18** chocolates instead of 9. **Turn it off from the chocolate desk** ("Jackpot prize" switch) if candy runs low. When off, 9 is the most anyone can win.
- Leaderboard = total points across all plays.

To change numbers, edit the `cfg_*` functions at the top of `schema.sql` (counts, points, ladder, cap, jackpot odds, gamble chance) and run the file again. Speeds, peek time and pick timers are in the `CONFIG` block of `index.html`.

`node tests/sim.js` simulates how many chocolates people end up with (it prints the shape and the total candy you would need). Its per-round success rates are guesses about people. Run it with your own numbers.

## Chocolate desk

- **Who is owed** lists everyone with chocolate to give. Tap **Give N** and they disappear. Updates live.
- **Check a claim**: type a name or the 3-digit claim code. If they are owed nothing you get the red **ALREADY CLAIMED** card with the time you gave it. A reused screenshot shows up here.
- **Jackpot prize** switch (see above).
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
