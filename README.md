# Stocking Shuffle

A one-page game for the UBC Residence Life Holiday Extravaganza. Players follow the chocolate through four shuffles on their phone; you hand out candy at a desk.

Three screens, one `index.html`, one `schema.sql`. No build step.

| Page | URL | Who |
|---|---|---|
| Player | `/` | Everyone, on their phone |
| Main screen | `/#/board` | Projector: leaderboard, live feed, big QR |
| Prize desk | `/#/desk` | Host, password protected |

## How the game works

- Join with a name and student number. Each phone gets **3 plays** (shown as 3 hearts).
- A play is **4 rounds**: watch the chocolate drop into a stocking, follow the shuffle, tap where it is. A wrong tap ends the play.
- Rounds get much faster and longer: 6, 12, 36 and 60 swaps. Points: 100, 200, 400, 800 (summed over all plays, leaderboard only).
- Prizes, by rounds cleared in a play:

| Rounds cleared | Prize |
|---|---|
| 0 or 1 | 1 gummy |
| 2 | 2 gummies |
| 3 | 3 gummies |
| 4 | 1 chocolate bar (instead of gummies, never both) |

A player is owed their **single best play**: a chocolate bar beats gummies, and they never get both. Plays never add up. If the bars run out, a 4-round winner gets 3 gummies instead.

Stock limits (18 chocolate bars, 100 gummies) are enforced on the server only. Players never see counts. When a limit is hit, the prize is quietly trimmed.

## Setup (once)

1. Create a free project at supabase.com.
2. SQL Editor: paste all of `schema.sql` and run it. It is safe to re-run (it keeps players and attempts, but replaces the rules).
3. Set the host password: `select set_host_password('your-password');`
4. Put the project URL and the **anon** key in the `CONFIG` block at the top of the script in `index.html`. The anon key is public by design. All rules live in database functions and anon can only read the leaderboard and event feed.
5. Publish `index.html` (GitHub Pages works). Never commit passwords or the service-role key.

## At the event

- Open `/#/board` on the projector.
- Open `/#/desk` on the host phone. Each person is listed with what they are owed; one **Give** button hands over everything. Search by name or claim code to check a screenshot.
- **Export student CSV** at the end for your records.

## Changing the rules

Edit the `cfg_*` functions at the top of `schema.sql` and re-run it. Stock limits live in the `game_settings` table (`bar_budget`, `gummy_budget`).

## Tests

Need a local Postgres and `playwright`, `pg`, `@supabase/supabase-js`.

```
node tests/db-tests.js     # rules, security, stock caps, host functions
node tests/e2e.js          # real browser: join, play, claim, board, desk, stockings visible, unique ids
node tests/sim.js          # rough prize totals for 50 players
```

`tests/mock-supabase.js` is a local stand-in for Supabase's REST layer, used only by the tests.
