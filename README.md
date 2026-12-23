# Manhunt

## Put it online (free, about 10 minutes, easiest on a computer)
1. Unzip this folder.
2. Make an account at github.com, create a new repository, choose "uploading an existing file",
   and drag in everything INSIDE the manhunt folder (including the public folder). Commit.
3. Make an account at render.com, then New > Web Service and connect that repository.
4. Set: Build Command `npm install`, Start Command `npm start`, Instance Type `Free`. Create it.
5. Open the https://....onrender.com link it gives you on your phone and send it to friends.

## Playing
- Allow location when the browser asks.
- To stay tracked with a locked phone or in another app, each player taps "Locked-phone tracking" in the lobby
  and sets up the free Traccar Client app (once per phone). Turn its tracking off after playing.
- Without that app, keep the site open with the screen on.
- Open the link a minute early: the free server sleeps when unused and takes about a minute to wake.
- Restarting the server ends any matches in progress.

## Run it on a computer (testing only)
`npm install` then `npm start`, open http://localhost:3000.
`npm test` checks the game rules.
