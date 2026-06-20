# ScoreKing

Live multiplayer card game scoreboard. Multiple players on separate phones see the same
game update in real time, backed by Supabase.

## What's already done

- Supabase project created, with two tables (`games`, `profiles`)
- `src/supabaseClient.js` is already wired to your project's URL and public key
- All game logic ported from the original artifact version

## Run it locally (optional — only if you want to test before deploying)

Requires [Node.js](https://nodejs.org) installed on your computer.

```bash
npm install
npm run dev
```

Then open the URL it prints (usually `http://localhost:5173`).

## Deploy it for real (recommended path — no local setup needed)

1. Create a free GitHub account if you don't have one: https://github.com
2. Create a new repository (e.g. `scoreking`), and upload this entire folder to it.
   - Easiest way: on the new repo page, click "uploading an existing file" and drag in
     every file/folder from this project.
3. Go to https://vercel.com and sign up (use "Continue with GitHub" — it's the simplest).
4. Click **Add New → Project**, then pick the `scoreking` repo you just created.
5. Vercel auto-detects it's a Vite app — leave all settings as default.
6. Click **Deploy**. After ~1 minute you'll get a real URL like
   `https://scoreking-yourname.vercel.app`.

That URL is what you share with everyone playing. Anyone who opens it on their
phone, picks a profile, and enters their PIN sees the same live game.

## Installing it like a real app on a phone

Once deployed, open the Vercel URL on your phone:

- **iPhone (Safari)**: tap Share → "Add to Home Screen"
- **Android (Chrome)**: tap the menu (⋮) → "Add to Home screen" / "Install app"

It'll then have its own icon and open full-screen, like a native app.

## Updating the app later

Whenever you want to change something:
1. Edit the files in the GitHub repo (or push changes from your computer)
2. Vercel automatically redeploys within ~1 minute — no manual steps needed

## Notes on the data model

- `games` table: one row (`id = "main"`) holding the entire current game state as JSON
- `profiles` table: one row (`id = "main"`) holding the list of player profiles/PINs as JSON
- Both tables are publicly readable/writable (see the SQL policies you ran in Supabase).
  This is fine for a casual scoreboard among friends — there's no sensitive data — but
  don't reuse this exact setup for anything where data privacy actually matters.

### Running multiple separate games at once (optional upgrade)

Right now everyone shares one game via the fixed row id `"main"`. If you ever want to
run two unrelated games at the same time without them overwriting each other, the fix is
small: replace `GAME_ROW_ID` / `PROFILES_ROW_ID` in `src/ScoreKing.jsx` with a room code
(e.g. typed in on a join screen, or read from the URL like `?room=ABCD`), and store it in
state instead of as a fixed constant. Ask Claude to add this if/when you want it.
