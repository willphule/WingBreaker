# Polish pass: plan and handoff

This file is the plan for the "polish and a little extra" pass, and the handoff if the pass stops part-way.
Work goes in the order below, and each batch is committed on its own, so whatever is checked off is in the repo and working.
The pass is mostly about flight mode, since that is the part that is landing best.

Status key: `[x]` done and pushed, `[ ]` not started, `[~]` partly done (see note).

## A. Flight feel

- [x] **A1. Hit-stop and slow motion.** A time scale inside `Flight`. Big kills freeze the action for a few frames. Boss kills and WINGBREAK get a short slow-motion stretch.
- [x] **A2. Better explosions.** An expanding shockwave ring, tumbling polygon debris, and smoke that hangs in the air. All scale with the size of the blast.
- [x] **A3. Damaged enemies smoke.** Anything below half health trails smoke and the odd spark, boss weapon pods included, so you can see what is nearly dead.
- [x] **A4. Speed and motion.** Wingtip vapour trails when you bank hard or roll. Speed lines at the screen edges that get stronger on boost rings, WINGBREAK and the outro.
- [x] **A5. Shots.** A muzzle flash at the ship's guns. Short trails on enemy shots so they are easier to read.
- [x] **A6. Boss entrance and death.** A "WARNING" strobe card with the boss name and letterbox bars while it arrives. On death: slow motion, a white flash and a shockwave.
- [x] **A7. Camera.** A small field-of-view punch on boost rings and WINGBREAK, and a small kick when the rail cannon fires.

## B. The extra: chains, close calls and WINGBREAK

- [x] **B1. Kill chain.** Kills less than about 2.2 seconds apart build a chain. The HUD shows `CHAIN x7` with a draining timer bar. Scrap dropped during a chain is worth more (up to double). Each step plays a rising blip.
- [x] **B2. Close calls.** An enemy shot that passes very close without hitting gives a `CLOSE CALL` popup, a little shield and some break meter.
- [x] **B3. WINGBREAK.** A break meter fills from kills, chains, close calls and shots knocked back with a roll. When it is full, press **Q or E** (gamepad **Y**, touch **BREAK**) to unleash it: about 6 seconds where the world slows down and you don't, your cannon fires a triple gold stream at double rate, and you can't be hurt. It ends with a shockwave that wipes enemy shots off the screen.
- [x] **B4. Results.** The results screen shows best chain, close calls and WINGBREAKs used. Best chain is saved in the overall stats.

## C. Audio

- [x] **C1. New and layered sounds.** Explosions get a crack, a body and a tail. New sounds for close calls, chain steps (rising pitch), break meter full, WINGBREAK, a low-hull warning beep and the boss warning klaxon.
- [x] **C2. Music filter.** The music goes muffled during slow motion, pause and death, then opens back up.

## D. Docs

- [x] **D1.** README updated with the new controls and mechanics. This file updated with what got done.

## Stretch (only if budget is left)

- [x] **S1.** Chain counter and hit-stop for the speeder, on-foot and gauntlet modes.
- [x] **S2.** An endless "Sortie" flight mode with a local high-score table.
- [x] **S3.** Ship paint schemes unlocked by S ranks.

## Where things stopped

Everything in the plan is done, stretch items included.

- **S1:** the speeder, on-foot and gauntlet modes share `G.Combo` in `js/common.js`. Flight keeps its own fuller version in `js/flight.js`.
- **S3:** paint schemes are `G.paints` in `js/models.js`. `G.models.shipPaint(id)` builds and caches one ship model per paint. The chosen paint is saved as `save.paint`, and the Paint Shop is `UI.paint` in `js/ui.js`.

Follow-ups done after the pass: Lantern Escort is a Sortie sector (losing the Lantern ends the run), the title screen shows your best Sortie score, and the speeder bike uses your paint.

Ideas for later, not started: paint for the on-foot pilot, and a per-wave Sortie leaderboard instead of one best score per sector.

## 3D renderer trial (branch `gl-canyon`)

Redstone Canyon is drawn by `js/gl.js` on a second canvas (`#gl`) under the 2D one. `flight.js` still runs all the game logic and still draws the HUD, reticle, markers and speed lines on the 2D canvas.

- A theme opts in with `gl: true` in `THEMES`. Only `canyon` has it. `Flight.drawGL()` is the 3D path; `Flight.draw()` is the classic one and is untouched for every other theme.
- `gl.js` reads the Flight object each frame: `ents`, `bolts`, `eb`, `parts`, `trails`, `arcs`, `p`, `view`, `camRoll`, `dist`. It uses the same projection as `G.r3d.project`, so 2D overlays line up.
- Not moved to 3D yet, so still drawn in 2D on top: laser gates, lightning strikes and geysers. To bring over another theme, build its scenery in `Renderer.setTheme()` (corridor, clouds, stars, lava, the Lantern) and move those three effects.
- Look and feel knobs, all in `js/gl.js`: lights in `setTheme()`, wall shape in `updateWalls()`, glow shapes in `BATCH_FS`, bloom and vignette in `FINAL_FS` and the `post.run()` call.
- `js/vendor/three.js` is generated (2 MB). It makes `dist/wingbreaker.html` about 2.5 MB; minifying it would need a bundler such as esbuild.

## Tuning knobs (all in `js/flight.js`)

- Break meter gain: `kill()` (0.025 a kill, 0.08 for heavies, plus a chain bonus), `graze()` (0.05) and the roll deflect in `updateEnemyBullets()` (0.04).
- WINGBREAK: 6 seconds (`wingbreak()`), world speed 0.5 (`update()`), end blast 45 damage (`breakBurst()`).
- Chain window: 2.4 seconds (`kill()`). Scrap bonus: +5% a step up to x2 (`chainMul()`).
- Close-call radius: 2.8 units (`updateEnemyBullets()`).
- Sortie difficulty per wave: `nextWave()` and the `diff` line in `buildScript()`.

## How it is tested

- `node --check` on every changed script.
- `node tools/shot.js <folder> canyon` for screenshots of the 3D renderer on the real graphics card.
- A headless Chromium smoke test (`tools/smoke.js`, needs Playwright) that loads each flight mission with `?mission=<id>`, holds fire while steering, fires WINGBREAK, jumps to the boss, kills it, and fails on any console error.
- Sortie was checked by forcing all eight bosses in turn into one run, then dying and reading the results screen.

## Notes for whoever picks this up

- All flight code is in `js/flight.js`. HUD widgets are in `js/common.js`, sounds and music in `js/audio.js`, input in `js/input.js`.
- There is no build step. `node tools/build.js` bundles everything into `dist/wingbreaker.html`.
- `?mission=<id>` jumps straight into a mission.
