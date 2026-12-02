# The Stall

A shared virtual bathroom stall, inspired by the old iPoo iPhone app. Everyone draws on one stall wall, votes on what stays, and posts in an ongoing thread. The header shows how many people are in the stall right now and how many visited today.

Node + Express + Postgres, with a plain HTML/JS front end that installs to the home screen as a web app (PWA). It has no build step and uses no WebSockets; the page refreshes from the server every 5 seconds.

## How the wall works

- You draw on the door, then press **Post**. Everything you drew becomes one *drawing*, signed with your nickname.
- Newer drawings are painted **on top of** older ones, so the wall slowly gets covered over.
- Each drawing lives **24 hours** by default. Every net 👍 adds **6 hours** (up to 7 extra days), and every 👎 takes 6 hours off (it still lasts at least 1 hour).
- A drawing fades out over its last 6 hours, then disappears.
- The beige swatch is **stall paint**, for covering up things you don't like.
- In **Vote** mode, tap a drawing to see who drew it, how old it is, its votes and how long it has left.

You can change all of these numbers at the top of `server.js` (`BASE_LIFE_H`, `HOURS_PER_VOTE`, `MAX_BONUS_H`, …).

## Poop map

- The **Map** tab has a **Drop a 💩** button. It asks for your location and leaves a permanent 💩 pin, like the original app.
- **Exact locations are never stored.** The server rounds each drop to a ~1 km grid square and places the pin at a random spot inside it.
- Each device can drop once every 10 minutes. The map loads only pins in the area you're viewing. Your own pins show slightly bigger.
- Map tiles come from © OpenStreetMap, and Leaflet is bundled in `public/vendor/`.

## Poop Run (Game tab)

- An endless runner like Chrome's offline dino game. Press the big **JUMP** button at the bottom (or tap the game, press Space or press ↑), and hold for a higher jump.
- Jump over 🧻 and 🪠. After 250 points 🪰 flies show up at head height: stay on the ground to pass under them.
- The speed ramps from 380 to 950 px/s.
- Each device keeps its best score on the shared top-10 board, under its nickname. The server rejects any score above 30 points per second of play time (the game's real maximum is about 24/s).

## Your account (⚙️)

- An "account" is a random device ID stored in the browser, plus a **required, unique name** registered on the server. There's no email or password.
- On first visit, a name screen appears that can't be skipped. Names must be 2–20 characters, unique ignoring capitalization, and not "Anonymous"/"admin". The server rejects drawings, votes, posts, pins and scores from devices with no name, and it always uses the name it has on file, never one the browser sends. Only registered names appear on the leaderboard.
- **Recovery code** (⚙️ → Get recovery code) looks like `STALL-XXXX-XXXX-XXXX-XXXX` (16 random characters). Only its SHA-256 hash is stored. Redeeming it in another browser (from the name screen or ⚙️) signs that browser into the same account, and multiple devices can share one account. Getting a new code cancels the old one. Each IP gets 10 redeem attempts per 10 minutes.
- **Change name** updates your name on every drawing, thread post, map pin and leaderboard entry.
- **Delete my data & start over** (`DELETE /api/me`) permanently deletes the device's drawings, votes, posts, pins, high score, visits and reports. The votes it cast are taken back out of other people's scores. The browser then gets a fresh device ID.
- Clearing browser storage or switching to a new phone also starts a new account, and the old data stays behind with no way to recover it.

## Moderation

- Each device can post up to 6 drawings per hour and 5 thread messages per minute. Drawings are size-capped.
- Anything reported by 3 different devices is hidden automatically.
- Admin, which needs the `ADMIN_TOKEN` env var:
  - `GET /api/admin/tag/:id` shows which device posted a drawing
  - `DELETE /api/admin/device/:deviceId` hides everything that device ever posted and deletes its map pins and high score

  Send the token in an `x-admin: <token>` header.

## Run locally

```bash
npm install
DATABASE_URL=postgres://user:pass@localhost/stall ADMIN_TOKEN=changeme npm start
# open http://localhost:3000
```
The tables are created automatically on first start.

## Deploy (Render + Neon)

1. Create a Neon database and copy its connection string.
2. Push this folder to GitHub, then create a Render **Blueprint** from it (it uses `render.yaml`). You can also make a plain Web Service with build `npm install` and start `npm start`.
3. Set `DATABASE_URL` to the Neon string. Render generates `ADMIN_TOKEN` for you.
4. On your phone, open the site and choose **Add to Home Screen**.

## Not in this version (possible next steps)

- Location-based local stalls
- Push notifications for thread replies
- An admin page instead of curl
