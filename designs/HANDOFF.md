# Stocking Shuffle: handoff to Claude Code

You are building a small web game for a UBC Residence Life event. The designs are finished and approved. This document is the full brief. Read all of it before writing code.

## 0. Ground rules

- The event is tonight, Mon Dec 7, 8:30 PM, Cedar 18th floor, and it runs about 2 hours. It needs to work, not be world class. Keep everything as simple as possible (KISS).
- Do not add features that are not in this document. If something is unclear, pick the simplest option and note it in the README.
- No build step, no framework, no npm dependencies for the app itself. The target is one `index.html` (inline CSS and JS) plus one `schema.sql`. Plain JS is fine. Load `@supabase/supabase-js` from a CDN.
- Free hosting and a free database only. No accounts for players.
- The owner (Maka) wants end to end control of the code and the repo, so create a git repo, commit as you go, and leave a README with exact deploy steps.
- Do not hardcode the host password anywhere in the frontend. It is checked on the backend only.

## 1. What the game is

A stocking slot machine. There are 3 stockings. One has chocolate and two have coal. The player watches where the chocolate is, the stockings shuffle, and the player taps where they think the chocolate ended up. Players join from a link or QR code on their own phone, enter a name, and play. Chocolate is a physical prize that the host (Maka) hands out at a table.

Surfaces:

1. **Player screens** (phone): join, play, win or coal, leaderboard, claim screen.
2. **Main screen** (projector or laptop): leaderboard and live feed only. Updates live.
3. **Chocolate desk** (Maka's phone, behind a host password): who is owed chocolate and how many, a Give button, and a lookup that catches reused screenshots.

## 2. Game rules

These are my working defaults. Maka has not confirmed them yet, so put them in one config object at the top of the script so they are easy to change.

- 3 rounds per attempt, each faster than the last.
- Swaps per round: 6, 10, 14. Swap duration in ms: 600, 420, 300.
- Each round starts with a 1.4 second peek that shows which stocking holds the chocolate, then the shuffle, then the player picks.
- A wrong pick ends the attempt. A correct pick moves to the next round.
- Score is cumulative: clearing round 1 gives 100, round 2 adds 200 (total 300), round 3 adds 300 (total 600). So the possible scores are 0, 100, 300, 600.
- The prize is 1 chocolate for clearing all 3 rounds (a win, 600 points).
- 2 attempts per device. The leaderboard shows each player's best score. A player who wins twice is owed 2 chocolates.

## 3. Architecture

- **Hosting:** one static page on Vercel (GitHub import or `vercel --prod`).
- **Database and live updates:** Supabase (Postgres plus Realtime). Free tier is plenty.
- **Routing:** hash routes in the single page.
  - `#/` player flow
  - `#/board` main screen (public, read only; players can already see the same data on their leaderboard)
  - `#/desk` chocolate desk (host password required)
- **No server of our own.** The browser talks to Supabase with the public anon key. All writes and all host actions go through `SECURITY DEFINER` Postgres functions. Tables are select-only for `anon` via row level security, with writes revoked.
- The Supabase anon key and URL are safe to put in the page. The service role key must never be in the repo.

### Tables (suggested)

- `players`: `id uuid pk`, `name text`, `device_token text unique`, `claim_code text unique` (format `SS-` plus 3 characters from an unambiguous alphabet, no 0/O/1/I), `created_at`.
- `attempts`: `id uuid pk`, `player_id`, `rounds_cleared int`, `score int`, `won bool`, `finished bool`, `created_at`.
- `rounds` (server side state for an attempt in progress): `attempt_id`, `round_no`, `start_pos int`, `swaps jsonb`, `final_pos int`, `picked int null`.
- `gives`: `id`, `player_id`, `qty int`, `created_at` (one row per Give tap).
- `host_secret`: single row, `pw_hash text` (use `crypt()` from pgcrypto). Maka sets it with one SQL statement.

Owed for a player is wins minus the sum of `gives.qty`. Never trust the client for this.

### Functions (all `SECURITY DEFINER`, granted to `anon`)

Player side:

- `join_game(name, device_token)`: returns the player, creating one if the token is new. Same token returns the same player.
- `attempts_left(device_token)`: 2 minus attempts started.
- `start_attempt(device_token)`: refuses if no attempts left. Creates the attempt and returns the first round's `start_pos` and `swaps` (generated on the server).
- `submit_pick(device_token, attempt_id, round_no, pick)`: the server compares the pick with `final_pos` that it computed from `start_pos` and `swaps`. Returns correct or not, the score so far, and the next round's data if there is one. Marks the attempt finished on a miss or after round 3.
- `get_claim(device_token)`: name, claim code, owed now, given so far, time of latest win. Used by the claim screen.

Host side (every function takes the password and checks it first, raising an error on a bad password):

- `host_list_owed(pw)`: players with owed greater than 0, with code, owed, and time of latest win.
- `host_lookup(pw, query)`: search by name or claim code. Returns wins, given, and the time of each give.
- `host_give(pw, claim_code, qty)`: inserts a `gives` row, refusing if it would exceed owed.

Realtime: publish `players` and `attempts` so the main screen and the player leaderboard update live. Reads for the leaderboard and feed use plain selects (or a view).

### Feed events

- "Name joined"
- "Name cleared N of 3 rounds"
- "Name cleared all 3 rounds" (bold, chocolate icon)

### Known limits, accepted for a 2 hour event

- Clearing browser storage or using a private tab gives a new device token and more tries. The real fraud control is the desk: a chocolate is only paid after a win exists on the server, once per claim code, and the desk shows the records. Mention this in the README so Maka knows.
- The swap sequence is sent to the client to animate, so a determined person could work out the answer from dev tools. The server still decides correctness. Accepted.

## 4. Screens and exact copy

Reference images are in `designs/`. The `.dc.html` files are the source of the designs. They contain reusable inline SVG `<symbol>`s for the stocking, chocolate, coal, snow, string lights, mountain scene, trees, snowman, candy cane and confetti. Lift those directly rather than redrawing them. Open the `.dc.html` files in a browser to see them (they reference a `support.js` that you can delete from a copy; the markup renders without it).

### Visual system

- Colors: navy `#002145`, deep `#00132B`, UBC blue `#0055B7`, sky `#6EC4E8`, light text `#BFD7EE`, card `#0B3266`, border `#1F4E8C`, gold `#FFC857`, red `#C8302A`, green `#1F7A4A` and `#3DBE7A`, cream `#FFF4DC`.
- Fonts: Bricolage Grotesque 800 for headings, Inter for everything else (load from Google Fonts).
- Do not use any UBC logo or crest.
- Layout rule from the owner: full bleed. Every screen uses the whole viewport. Title at the top, the main content centered in the middle, buttons pinned to the bottom. No big empty areas. Phone screens are designed at 390 by 844; make them fill any phone height with the same structure (`min-height: 100dvh`, flex column, middle block centered).
- String lights across the top of every screen. Falling snow dots in the background. Mountain and trees scene at the bottom of the join screen, the three game screens (peek, shuffle, pick) and the admin login.

### Player screens

1. **Join.** Eyebrow `RESIDENCE LIFE HOLIDAY EXTRAVAGANZA`. Title `Stocking Shuffle` with "Shuffle" in gold. `Mon, Dec 7 · 8:30 PM · Cedar, 18th Floor`. Body: `Follow the chocolate through the shuffle. Find it three times in a row and it's yours.` Label `Your name`, placeholder `First name is fine`. Red button `Start playing`. Below it a link `See leaderboard` and the text `2 tries per phone`. Snowman scene at the bottom.
2. **Peek.** Top bar `Round 1 of 3`, three progress segments, `Score 0`. Title `Remember this one`. Body `The chocolate is in the middle stocking. The shuffle starts in a moment.` (the text names the real position, or say `Remember where the chocolate is`; the chocolate icon shows over that stocking for 1.4 s).
3. **Shuffle.** Title `Keep your eyes on it`. Body `Swap 4 of 6. Each round is faster than the last.` (live swap counter). Animate stockings swapping places in the cabinet; dashed arrows are decoration.
4. **Pick.** Title `Where is the chocolate?` Body `Round 2. Tap the stocking you think it's in.` (live round number). Three dashed tap targets.
5. **Win.** Confetti. Reveal labels `Coal` and `Chocolate` under the stockings, chocolate one highlighted. Title `Chocolate!` in gold. Body `You earned 1 chocolate. Show the host your claim.` Buttons: gold `Show my claim`, outlined `Play again · 1 try left` (hide when no tries remain), link `See leaderboard`.
6. **Coal.** Same cabinet with reveal, the player's wrong pick highlighted red with the label `Your pick`. Title `Coal this time`. Body says how many rounds they cleared and their points, for example `Cleared 1 of 3 rounds · 100 points`. Buttons: red `Try again · 1 try left` (hide when none left), link `See leaderboard`.
7. **Leaderboard.** Title `Leaderboard`, green `Live` dot. Rows with rank badge (gold, silver, bronze for top 3), name, green `WIN` pill for winners, score. The current player's row has a gold border and `· you`. Outlined `Back` button pinned at the bottom. Show as many rows as fit; scroll if more.
8. **Claim (the screenshot screen).** Cream ticket with a chocolate icon, a huge number (chocolates owed), `chocolate to claim`, a dashed tear line with side notches, then rows: `Name`, `Claim code` (large, letter spaced, e.g. `SS-4K7`), `Won` (date and time of latest win). Text below: `Screenshot this screen and show it to the host. Each claim code works once.` If the player has nothing owed, show `Already claimed` instead of the number. Outlined `Back` button pinned at the bottom.

### Main screen (`#/board`, 1280 by 800 and scales up to a projector)

Lights across the top. Header: eyebrow `RESIDENCE LIFE HOLIDAY EXTRAVAGANZA`, title `Stocking Shuffle`, right side a green `Live` dot and `Play at <the real URL>` (also render a QR code if it is easy, otherwise skip). Two cards filling the rest of the screen:

- **Leaderboard** (left): 8 rows, rank badge, name, `WIN` pill, big score.
- **Live feed** (right): 8 rows, time, text, bold plus a chocolate icon for full wins.

Nothing else on this screen. It must fill the viewport and scale text with the viewport width.

### Chocolate desk (`#/desk`, designed for a phone)

- **Login.** Eyebrow `HOST ONLY`, title `Chocolate desk` with "desk" in gold, body `See who is owed chocolate and check claims.`, label `Host password`, password input, red `Open` button. Mountain scene at the bottom. Store the unlocked password in `sessionStorage` and send it with each host call.
- **Who is owed.** Title `Chocolate desk` with a `Live` dot. Gold line `6 chocolates to give` (the total owed). Search input labelled `Check a claim`, placeholder `Name or claim code`. Rows: name, `SS-4K7 · won 8:52`, and a green `Give N` button (N is that person's owed count). Tapping Give calls `host_give` for N and the row disappears. Updates live.
- **Reused screenshot.** When the search matches someone who is owed nothing, show a big card with a red border: red pill `ALREADY CLAIMED`, the name, `SS-8QD · won 8:44 PM`, two rows (`Their screenshot says` and the number, `Records say` and `1 given at 9:12 PM`), and the line `Already used. Do not give another chocolate.` Outlined `Back to list` button pinned at the bottom. When the person is still owed, show the same layout in green with the Give button instead.

## 5. Setup steps to put in the README

1. Create a free Supabase project. Paste `schema.sql` into the SQL editor and run it. Set the host password with the one line the README documents (hashing with `crypt`).
2. Put the Supabase URL and anon key into the config block at the top of `index.html`.
3. Push the repo to GitHub and import it in Vercel (or run `vercel --prod`). Static site, no build command, output directory is the repo root.
4. Print or show the QR code for the Vercel URL.

If Supabase is connected to your session as an MCP tool, you can create the project and run the SQL yourself. Otherwise give Maka the exact steps.

## 6. Test before declaring done

Run these against the real Supabase project, ideally with a Playwright script, and report what passed:

- Join with a name, then reload: same player comes back (device token).
- Play an attempt to a win: owed becomes 1, claim screen shows `1`, the leaderboard and feed update on a second open tab without a refresh.
- Play a losing attempt: score is right (0, 100 or 300), the attempt ends.
- Third attempt on the same device is refused by the server.
- Desk: wrong password is rejected by the backend. Right password lists the winner. Give removes them from the list. A second Give for the same code is refused. Searching that code shows the `ALREADY CLAIMED` card with the time of the give.
- Calling the host functions directly with a bad password returns an error (not data).
- `anon` cannot insert or update any table directly.
- Check every screen at 390 by 844 and 375 by 667 for phones, and 1280 by 800 and 1920 by 1080 for the main screen. Nothing overflows, nothing leaves a big empty area.

## 7. Done means

A GitHub repo with `index.html`, `schema.sql`, `README.md`, deployed on Vercel at a URL Maka can share, with the host password set and the test list above passed. Tell Maka the URL, the desk URL, and where the password lives.
