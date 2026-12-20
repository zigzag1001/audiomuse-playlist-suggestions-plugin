# Playlist Suggestions - Dev Preview Harness & Browser Tests

Developer/QA-only tooling for the **Playlist Suggestions** plugin (`playlist_suggestions`).
Nothing in this `dev/` folder ships with the plugin package; the build script excludes it.
The browser tests live separately in [`test/ui/run_ui_tests.js`](../../../test/ui/run_ui_tests.js).

This repository is the standalone home of the plugin: its source lives in
`plugins/playlist_suggestions/` (blueprint, `service.py`, `recommender.py`, the plugin
template and static assets). The harness and browser suite still need a companion
**AudioMuse-AI core checkout** for the real core modules (`config`, `plugin/api.py`,
`tasks`, `app_server_context`) and the real core page shell (`templates/plugin_page.html`,
`includes/layout.html`, `static/style.css`, `menu.css`, `menu.js`, `server_selector.js`).
Plugin code is **always** loaded from this repository: `audiomuse_plugins.__path__` points
only at `<this repo>/plugins`, and the harness refuses to start if the loaded plugin file
is not under `plugins/playlist_suggestions/`. The core checkout's own `plugins/` folder is
never searched.

Both tools resolve the core checkout root in the same order:

1. `AUDIOMUSE_CORE` environment variable - a path to the AudioMuse-AI checkout root
2. default: the sibling checkout `..\AudioMuse-AI` next to this repository root

(The harness additionally accepts `--core PATH`, which overrides the environment variable.)
A missing or incomplete core root stops startup with an error naming the missing entries
and explaining how to set `AUDIOMUSE_CORE`.

The harness runs the **real plugin code** and the **real core page shell**, and replaces
only the heavy backend edges (database, media server, IVF index, `/api/demo`, audio
stream) with small in-memory fakes. That means the pages, JSON API, ranking, error
mapping, server scoping and the core plugin layout are all exercised for real.

| Layer | Real or stub? |
| --- | --- |
| Core `plugin/api.py` `render_page`, real core `templates/plugin_page.html` -> `includes/layout.html` | **Real**, from the core checkout (`$AUDIOMUSE_CORE/templates`, `$AUDIOMUSE_CORE/static`: `style.css`, `menu.css`, `menu.js`, `server_selector.js`, sidebar, scope chip) |
| `plugins/playlist_suggestions/__init__.py` blueprint, routes and validation | **Real**, from this repository (loaded through the real `register(ctx)` and the `audiomuse_plugins` namespace package pointed at `<this repo>/plugins`) |
| `service.py` (playlist normalisation, profile, exclusions, ranking orchestration, append/idempotency, error mapping) | **Real** |
| `recommender.py` (profile centroid, cosine fit, artist cap, duplicate suppression) | **Real** |
| `plugins/playlist_suggestions/templates/playlist_suggestions.html`, `plugins/playlist_suggestions/static/playlist_suggestions.css`, `plugins/playlist_suggestions/static/playlist_suggestions.js` | **Real**, from this repository (served from the blueprint's `/assets` static route) |
| `plugin.api.list_servers` / `use_server` / `get_tracks_by_ids` / `get_db` | Stubbed: scenario servers, contextvar scope, mock catalogue, fake cursor serving float32 embeddings |
| `tasks.mediaserver.*`, `tasks.mediaserver.registry.*` | Stubbed: in-memory playlists, identity canonical ids, `availability_sql` returns `1=1` |
| `tasks.ivf_manager.find_nearest_neighbors_by_vector` | Stubbed to `[]`, so the real embedding-scan fallback runs |
| `app_server_context.resolve_request_server_id` | Stubbed: resolves `server` query/body against the scenario servers |
| `POST /api/demo` and `GET /api/recording_search/play/<id>` | Stubbed by the harness (real timing/null/503/500 behaviour, real 3 s WAV audio) |
| Every other core `/api/*` route, Postgres, music servers, neural fingerprints | Not present |

## Prerequisites

* A companion **AudioMuse-AI core checkout** containing `config.py`, `plugin/api.py`,
  `tasks/`, `templates/plugin_page.html` and `static/`. By default this is the sibling
  checkout `..\AudioMuse-AI` next to this repository; otherwise set `AUDIOMUSE_CORE`
  (e.g. `$env:AUDIOMUSE_CORE = 'D:\src\AudioMuse-AI'`).
  Nothing in the core checkout is modified by the harness or browser suite, and the
  core's own `plugins/` folder is not needed (it may even be absent).
* Microsoft Edge at `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
  (override with `PSI_EDGE_PATH`).
* A small local tooling folder at `<this repo>/.qa-tools/` that is **not committed**
  (listed in `.gitignore`) and is not part of the plugin package or the core
  requirements. Provision it once in the standalone repo with the commands below; the
  harness and runner auto-detect it. The files are:

* `.qa-tools/venv` - Python 3.12 venv with `flask numpy requests psycopg2-binary PyYAML argon2-cffi PyJWT pytest psutil packaging`
* `.qa-tools/node/node_modules/playwright-core` - drives the installed Microsoft Edge; no browser download

Create it from scratch in the standalone repo root (plain `pip install` without
`--no-cache-dir --only-binary :all:` can spin on this host):

```powershell
cd path\to\audiomuse-playlist-suggestions-plugin
python -m venv .qa-tools\venv
.qa-tools\venv\Scripts\python.exe -m pip install --no-cache-dir --only-binary :all: --timeout 20 --retries 1 `
  flask numpy requests psycopg2-binary PyYAML argon2-cffi PyJWT pytest psutil packaging
New-Item -ItemType Directory -Force .qa-tools\node | Out-Null
Set-Content .qa-tools\node\package.json '{"name":"psi-qa-tools","private":true,"version":"1.0.0"}'
npm install --prefix .qa-tools/node playwright-core --no-audit --no-fund
```

The runner looks for Python in this order: `QA_PYTHON`, `<this repo>/.qa-tools/venv`,
`%TEMP%\core-api-venv` (the QA venv used for earlier core verification, if it still
exists), then `python` on `PATH`. It therefore works without the repo-local venv when
`%TEMP%\core-api-venv` is already provisioned, or you can point `QA_PYTHON` at any
Python with the packages above. Likewise `PLAYWRIGHT_CORE_PATH` can point at any
installed `playwright-core` (for example one installed under `%TEMP%`) instead of
`.qa-tools/node/node_modules/playwright-core`.

`node test/ui/run_ui_tests.js` is the only repository file needed besides the core
checkout and those tools. The runner passes its resolved core root to the harness as
`AUDIOMUSE_CORE`.

## Run the preview harness

```powershell
cd path\to\audiomuse-playlist-suggestions-plugin
.qa-tools\venv\Scripts\python.exe -u plugins\playlist_suggestions\dev\harness.py --port 5177
# open http://127.0.0.1:5177/plugins/playlist_suggestions/
```

Core root comes from `--core PATH`, then `AUDIOMUSE_CORE`, then the sibling
`..\AudioMuse-AI` checkout. To point at a core checkout elsewhere:

```powershell
$env:AUDIOMUSE_CORE = 'D:\src\AudioMuse-AI'
.qa-tools\venv\Scripts\python.exe -u plugins\playlist_suggestions\dev\harness.py --port 5177
# or: ... harness.py --port 5177 --core D:\src\AudioMuse-AI
```

Options: `--port 5177`, `--host 127.0.0.1`, `--scenario normal`, `--core PATH`,
`--verbose`, `--help` (documents core-root detection and the plugin source location).
`AUDIOMUSE_CORE`, `PSI_SCENARIO` and `PSI_HARNESS_PORT` work too. Startup takes a few
seconds (it imports the core config/database modules and the real plugin); DB connection
warnings printed by core imports are silenced. On a successful start the harness prints
the plugin repo, the exact plugin file loaded, the resolved core root and where it came
from, and the core templates/static folders. If the core root is missing or incomplete,
startup stops with an error listing the missing entries; if the plugin resolves outside
`plugins/playlist_suggestions/` in this repo, it refuses to run.

The harness exposes the plugin page at `/plugins/playlist_suggestions/` and the real
plugin API at:

* `GET /plugins/playlist_suggestions/api/playlists?server=<id>`
* `GET /plugins/playlist_suggestions/api/suggestions?playlist=<id>&limit=<n>&server=<id>`
* `POST /plugins/playlist_suggestions/api/add` with `{playlist_id, item_id, server}`

### Harness control endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /__harness/health` | `{ok, real_plugin, plugin_repo_root, plugin_root, plugin_file, core_root, scenario, servers, playlists, scenarios}` - useful to confirm which plugin file and core root the process actually loaded |
| `GET /__harness/state` | current scenario, in-memory playlists, recorded requests, appends, demo calls, counters |
| `GET/POST /__harness/scenario` | switch scenario: `?name=slow` or JSON `{"name":"slow"}`; rebuilds the dataset and clears logs |
| `POST /__harness/reset` | reset to a scenario (default `normal`): playlists, append log, request log, counters |

Example:

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:5177/__harness/reset -ContentType application/json -Body '{"scenario":"slow"}'
(Invoke-RestMethod http://127.0.0.1:5177/__harness/state).requests | Format-Table method, path
```

A scenario is global to the harness process, so switching it while a page is open changes
what the next API call returns; reload the page to re-run page-load behaviour. The browser
test runner starts its own fresh harness process on port `5199` so Python changes are
always picked up.

## Scenarios

Set with `--scenario`, `PSI_SCENARIO`, `GET/POST /__harness/scenario?name=...`, or reset with
`POST /__harness/reset {"scenario":"..."}`.

| Scenario | Behaviour |
| --- | --- |
| `normal` | Two servers (Living Room default, Office Jellyfin), four playlists on the default server, 20 ranked songs, mixed demo availability |
| `single_server` | Default server only: no sidebar picker, no scope chip, no plugin server pill |
| `single_playlist` | Only `pl-focus` on the default server -> auto-selected on load |
| `neural_off` | `POST /api/demo` answers 503 -> `Opening preview` fallback |
| `demo_null` | `POST /api/demo` answers null times for every song -> `Opening preview` |
| `demo_error` | `POST /api/demo` answers 500 -> `Opening preview` |
| `audio_error` | Audio stream answers 500 -> friendly playback error toast, player/row reset |
| `playlists_empty` | `/api/playlists` returns `[]` -> "No playlists found" state |
| `playlists_error` | `/api/playlists` fails (real service maps it to 502) -> error + Try again |
| `playlists_error_once` | First `/api/playlists` fails, retry succeeds |
| `suggestions_error` | `/api/suggestions` fails (502) -> queue error + Retry |
| `suggestions_error_once` | First `/api/suggestions` fails, Retry succeeds |
| `add_error` | `POST /api/add` fails (real service maps it to 502) -> row re-enabled + error toast |
| `add_already` | The song is present by the time the add runs -> `already_present: true`, no append call |
| `slow` | Slow network: first suggestions lookup 1.5 s, later ones 0.35 s; first demo lookup 1.2 s, later 0.35 s; audio 0.35 s; add 0.9 s; playlists refresh 0.7 s |
| `long_titles` | Very long playlist names, and long titles/artists/albums on the first eight songs |
| `xss` | Hostile HTML/script strings in song title/artist/album, a hostile playlist name and `window.__psiXss` canaries |

`slow` is deliberately asymmetric: the first request is slower so a stale response would
arrive after the newer one if the frontend did not abort/token-check.

## Mock data (`mock_data.py`)

* **Servers**: `srv-home` "Living Room" (navidrome, default), `srv-office` "Office Jellyfin".
* **Default-server playlists**
  * `pl-focus` "Deep Focus Flow" - 42 tracks (38 analysed seeds + 4 unanalysed), 20 candidates -> 12 suggestions at limit 12, 20 at limit 24.
  * `pl-empty` "Sunday Morning Coffee" - 0 tracks -> `empty_playlist`.
  * `pl-unanalysed` "Unanalysed Roadtrip" - 12 unanalysed tracks -> `no_analysis`.
  * `pl-full` "Everything Already In Here" - 62 tracks, every candidate already present -> `no_candidates`.
* **Office-server playlists**: `pl-office` "Office Ambience" (8 seeds, 6 candidates `off-2001`..`off-2006`) and `pl-office-empty` "Lunch Break Queue".
* **Ranking is computed by the real code.** Each track has an 8-dim float32 embedding on an angle circle: playlist seeds cluster around angle 0, candidate `n` sits at `0.012 + n * 0.075` rad, so fit falls monotonically `0.9974, 0.9937, 0.9844, ... 0.1331` (100% -> 13%). The fake cursor serves candidate rows to `service._scan_embedding_candidates`; `recommender` scores and orders them. Nothing about the ranking or fits is hard-coded in the harness.
* **Special rows**
  * `nav-1003` - very long title/artist/album.
  * `nav-1004` - apostrophes and `&`/`<`/`>` in text (`Don't Stop the Music`, `O'Brien & The Band`, `A < B > C`).
  * `nav-1007` - no tempo/energy/key/scale metadata (no chips) and the demo lookup answers null times -> `Opening preview`.
  * `nav-1008` - the demo lookup answers invalid times (`end < start`) -> `Opening preview`.
  * `nav-1020` - lowest fit (13%).
* **Audio**: `GET /api/recording_search/play/<item_id>` streams a real 3.0 s, 22.05 kHz mono 16-bit WAV (440 Hz + 660 Hz tone, short fades), so the browser's `<audio>` element genuinely loads, plays, advances, ends and can fail. `start`/`seconds` are validated like the core route (400 when malformed or out of range).
* **Demo**: `POST /api/demo` normally answers `start=42.0, end=72.0, duration=236.0` per item, so a demo plays from 42 s for 30 s (the 3 s mock clip is returned regardless of offset). `neural_off` answers 503 `{error, results: []}`; `demo_error` answers 500.

## Run the browser tests

```powershell
cd path\to\audiomuse-playlist-suggestions-plugin
node test\ui\run_ui_tests.js
```

The runner resolves the core root from `AUDIOMUSE_CORE` or the sibling `..\AudioMuse-AI`
checkout, checks the required core entries exist, and passes that root to the harness as
`AUDIOMUSE_CORE`. It spawns `plugins/playlist_suggestions/dev/harness.py` with the QA venv
Python on port `5199` with its working directory set to this repository root (a fresh
process, so the latest backend/static files from this repo and the core templates/static
are used), launches headless Edge through `playwright-core`, runs the tests serially,
writes screenshots and `plugins/playlist_suggestions/dev/artifacts/ui-test-report.json`,
then stops the harness. Runtime is about 80 s. The startup log prints the plugin repo
and the exact plugin file loaded, the core root used, and the artifact directory.

The standalone-repo migration was recertified with this command against the sibling core
checkout after the core's own `plugins/` folder had been removed: **40/40 tests passed**
in 77.2 s, producing 36 screenshots plus the report. The report records the run timestamp
(`at`), `pluginRepo`, `harnessPath`, `coreRoot`, `harness` URL, Edge path, artifact
directory and per-test results.

Useful flags / environment variables:

* `--filter=<substring>` - only tests whose name contains the text (e.g. `--filter=add`, `--filter=slow`)
* `--headed` - watch the run in a visible Edge window
* `--url=http://127.0.0.1:5177` / `PSI_HARNESS_URL` - run against an already running harness (no spawn)
* `AUDIOMUSE_CORE` - core checkout root for the spawned harness (default: sibling `..\AudioMuse-AI`); ignored when `--url` targets an external harness
* `PSI_EDGE_PATH`, `QA_PYTHON`, `PSI_HARNESS_PORT`, `PSI_ARTIFACTS_DIR`, `PLAYWRIGHT_CORE_PATH`
  - tool overrides; the artifact default is `<this repo>/plugins/playlist_suggestions/dev/artifacts`
  and the `playwright-core` default is `<this repo>/.qa-tools/node/node_modules/playwright-core`

No autoplay override is passed: every playback starts from a real click / `Enter` / `Space`
key press, under the browser's default autoplay policy (verified working in headless Edge
on this host). Each test gets a fresh browser context (clean `localStorage`, cookies) and
calls `/__harness/reset` first. The runner fails on unexpected console errors, uncaught page
errors, failed requests or HTTP >= 400 responses; tests for error/abort paths allowlist
exactly the expected failures.

### Coverage (40 tests)

| Area | Tests |
| --- | --- |
| Shell, theme, layout | `01` real core layout + plugin page clean load; `02` sidebar open + dark toggle via real `menu.js`, persists across reload; `33`/`34` prefers-color-scheme dark, list/player/added + toggling back to light; `28` single-server hides picker/scope chip/pill yet still scopes requests |
| Playlists | `03` error -> Try again recovers; `04` empty list; `05` single playlist auto-selects + persists; `26` auto-restore after reload, stale saved id ignored; `27` Office server scoping (playlists, suggestions, demo, audio, add, other server untouched) |
| Suggestions | `06` ranking/order/fits/chips/summary/footer/long+special text; `07` Show more (limit 12 -> 24, appends to 20, hides when exhausted); `08` error -> Retry; `09` `empty_playlist` / `no_analysis` / `no_candidates` copy + actions; `25` Refresh suggestions re-reads playlist, excludes the newly added song and updates analyzed count; Refresh playlists keeps selection/rows |
| Playback | `10` click row -> demo POST -> real WAV plays, row highlight, mini-player; `11` same-row pause/resume, mini-player toggle + stop; `12` switching rows while playing; `13` audio `ended` resets; `14` audio stream failure -> friendly toast + reset; `37` clicking the same row while its lookup is pending cancels and never fetches audio; `40` Show more while playing keeps playback + playing row, appended row can take over |
| Demo fallback | `15` null times (nav-1007) and invalid times (nav-1008) -> `Opening preview`, `start=0&seconds=30`; `16` 503 neural disabled -> preview, lookup cached per song (2 demo calls for 3 plays); `17` 500 and `demo_null` -> preview |
| Add | `18` + posts exact `{playlist_id,item_id,server}`, marks added, count 42->43, no demo/audio request, playback stays idle; `19` add while playing keeps playback/audio, adds row; `20` `already_present` -> added + explanatory toast, no media-server append; `21` add error -> + re-enabled, error toast, count unchanged, retry succeeds; `22` slow: loading chrome, disabled controls, two concurrent adds -> 44, double-click guard sends 2 requests; `38` add finishing after switching playlists names the real target playlist, new view untouched, switching back shows added song excluded + count 43/analyzed 39 |
| Rapid switching | `23` slow: click row A (1.2 s lookup) then row B (0.35 s); B plays, stale A never requests audio or hijacks state; switching while playing moves playback; `24` slow: select pl-focus then pl-empty; stale pl-focus suggestions never overwrite the newer empty state |
| Input safety / a11y | `29` hostile title/artist/album + playlist name render literally, create no nodes, `window.__psiXss` stays undefined, toast/summary/options safe; `35` Tab focus-visible outline, Enter plays, Space pauses/resumes, Tab to +, Enter adds without stopping playback, focus returns to row after stop, live regions present; `36` every visible button has an accessible name, decorative SVGs `aria-hidden`, `type=button`, single `h1`; `39` `prefers-reduced-motion` disables equalizer/toast/player/row animations while playback still works |
| Responsive | `30` long titles on desktop: wrap, no clipping, no overlap, no page overflow; `31` long titles at 390 px; `32` mobile 390x844: idle/list/playing/added, no horizontal scroll, + targets >= 38x38 CSS px, player + controls fit the viewport, tap pause/resume/stop, toast inside viewport |

Tests `22` and `38` are also regression tests for the two add-flow defects found and fixed
during this build (see below).

## Artifacts

All in this repository at `plugins/playlist_suggestions/dev/artifacts/` (regenerated by
each full test run: 36 screenshots + `ui-test-report.json` = 37 files; the report lists
the exact files saved). Before a certification run, clear old `_fail-*.png` screenshots
and any stale files so the folder contains exactly the current run's evidence:

```powershell
Remove-Item plugins\playlist_suggestions\dev\artifacts\* -Force
node test\ui\run_ui_tests.js
```

No probe scripts are needed; any `__pycache__/` or `.pytest_cache/` created by Python
tooling is covered by `.gitignore` and can be deleted before hand-off.

| File(s) | Shows |
| --- | --- |
| `desktop-light-01-idle.png` | First load, desktop 1440x1000, real core shell, default collapsed sidebar |
| `desktop-light-02-suggestions.png`, `desktop-light-03-suggestions.png` | Full page with 12 ranked suggestions, light theme |
| `desktop-light-04-sidebar-open.png`, `desktop-light-11-sidebar-open.png` | Real sidebar open: full nav, server picker, active Plugins submenu, scope chip |
| `desktop-light-05-all-20-suggestions.png` | After Show more: 20 rows, button hidden |
| `desktop-light-06-playing.png` | Demo playing: glowing row, equalizer, mini-player with `Demo` pill and progress |
| `desktop-light-07-opening-preview.png`, `desktop-light-08-opening-preview-503.png` | Fallback playback labelled `Opening preview` (null times / 503) |
| `desktop-light-09-added.png` | Playing row + added row (green check, `Added` chip, toast, track count 43) |
| `desktop-light-10-single-server.png` | Single-server install: no scope chip, no server pill |
| `desktop-dark-01-idle.png` ... `desktop-dark-05-sidebar-open.png` | Dark theme idle / full list / playing / added / sidebar open |
| `empty-00-no-playlists.png` | Playlist list empty |
| `empty-01-playlist-empty.png`, `empty-02-no-analysis.png`, `empty-03-no-candidates.png` | Three empty-reason panels with copy + actions |
| `error-01-playlists.png`, `error-02-suggestions.png`, `error-03-add.png`, `error-04-audio-failure.png` | Playlist load error + Try again, suggestions error + Retry, add error toast with + re-enabled, audio failure toast with player reset |
| `state-01-loading-skeleton.png`, `state-02-add-pending.png` | Slow-network loading skeleton / disabled chrome, and two adds pending (spinner, aria-busy) |
| `mobile-01-idle.png`, `mobile-02-suggestions.png`, `mobile-03-playing.png`, `mobile-04-added.png` | 390x844 phone (2x DPR): idle, full list, mini-player, added row + toast |
| `mobile-05-long-titles.png` | Long names/titles on a phone |
| `long-01-desktop-long-titles.png` | Long playlist/song/artist names wrapping on desktop |
| `a11y-01-keyboard-focus.png`, `a11y-02-reduced-motion.png` | Keyboard focus ring on the row button; reduced-motion playback |
| `xss-01-escaped-list.png`, `xss-02-escaped-toast.png` | Hostile strings shown as literal text in list/summary/option and in the toast |
| `ui-test-report.json` | Run timestamp (`at`), plugin repo, harness path, core root, harness URL, Edge path, artifact directory, pass/fail per test with duration, failure messages, screenshot list |

## Defects found during browser verification

Both were found by the Playwright suite against the real backend + real frontend and are
**fixed and retested** (tests `22` and `38`).

1. **Concurrent adds under-counted the playlist track stat** (add flow, low/medium severity)
   * Repro (as first observed): `slow` scenario, `pl-focus` at 42 tracks; click + on `nav-1002` and + on `nav-1003` before either completes. Both rows reached `added` and two success toasts appeared, but `#psi-stat-tracks` showed 43 while the playlist actually held 44.
   * Cause: the pre-append snapshot + 1 was reported by both concurrent responses, and the UI took `max(current, serverCount)`.
   * Fix: backend `service.add_song` now re-reads the playlist after a successful append and returns the authoritative `track_count` plus `track_count_confirmed`; frontend `mergeTrackCount()` uses `max(base, serverCount)` when confirmed and `max(base + added, serverCount)` for unconfirmed/older responses.
   * Retested: test `22` -> 44 shown, 44 stored, 2 requests; test `18` sequential 42 -> 43; test `20` already-present unchanged; test `25` refresh authoritative.

2. **Add toast named the wrong playlist after switching mid-flight** (copy only, low severity; no data corruption)
   * Repro: `slow` scenario on `pl-focus`; click + on "Paper Planes Over Kyoto" (`nav-1002`), immediately switch the chooser to "Sunday Morning Coffee" (`pl-empty`). The append landed on `pl-focus` (43 tracks) and `pl-empty` stayed empty, but the toast read `Added “Paper Planes Over Kyoto” to “Sunday Morning Coffee”.`
   * Cause: `performAdd` built the toast name from the current view's `state.playlistData` instead of the playlist the request targeted / `data.playlist_name`.
   * Fix: `performAdd` now prefers `data.playlist_name`, then the playlist captured at click time, then the current view; the error toast uses the same name.
   * Retested: test `38` -> toast names "Deep Focus Flow", `pl-empty` view stays at 0 tracks, switching back shows 43 tracks / 39 analysed and `nav-1002` excluded from suggestions.

No open functional or visual defects are known in the plugin at the end of verification.
Non-blocking visual observations from screenshot review are listed below.

## Visual review notes

Reviewed screenshots: desktop light/dark idle, list, playing, added, sidebar open, long
titles; mobile idle/list/playing/added/long titles; empty, error, loading and XSS states.

Strengths:

* Distinct, cohesive identity (indigo/cyan gradient hero, instrument-art illustration, matching icon tiles) that still sits comfortably inside the core AudioMuse shell; reads as a first-party page rather than a bolted-on plugin.
* Clear three-step mental model in the hero ("Pick a playlist -> Tap a track to audition -> Add the keepers with +") reinforced by the "How the blend works" idle guide and the "Now blending" summary strip (tracks vs analyzed, plain-language fit explanation).
* Ranked rows scan well: rank, play affordance, title, artist/album, BPM/energy/key chips, fit % with a miniature bar and tier colour, then a clearly separated circular +. The 100% -> 13% range reads naturally; missing metadata degrades to just fewer chips (no empty pills).
* State changes are unmistakable: playing row gets an accent rail, tinted background, purple equalizer button and animated bars; added row turns the + into a green check with an `Added` chip while keeping the row playable; errors use a red-tinted inline alert / toast; the mini-player uses a dark glass card with a cyan `Demo` pill vs amber `Opening preview` pill, so the fallback is honestly labelled.
* Long content degrades gracefully: desktop wraps titles to two lines and ellipsizes artist/album with separators; the summary name wraps to three lines without pushing the Refresh button; long playlist names ellipsize in the native select; mobile clamps titles to two lines and hides album/energy chips, keeping the + target and fit visible.
* Dark theme is genuinely themed (not an inverted afterthought): cards, rows, chips, toast, player and empty/error panels all follow the dark palette with good text contrast; toggling from the real core sidebar re-themes the plugin and persists across reload. The sidebar-open view confirms the picker, active Plugins submenu and scope chip line up with the core layout.
* Error and recovery paths look designed, not accidental: inline playlist alert with Try again, queue error with Retry, add error toast with the + visibly re-enabled, audio failure toast with player hidden.
* Mobile composition (390 px): everything stays inside the viewport (no horizontal scroll); touch targets for + and player controls are ~40 px; the mini-player stays docked at the bottom above the safe-area inset; the toast stacks above it when playing.

Non-blocking observations (not defects, none fixed):

* **Core shell:** on a phone, the floating core hamburger button (`.menu-toggle`, fixed top-left) overlaps the top-left of plugin cards once the page is scrolled (visible over the "Now blending" icon in the mobile playing/added shots). This comes from the pre-existing core layout, not plugin CSS; other pages should behave the same. Worth a core-level look if it bothers anyone.
* **Mobile long titles:** long titles are clamped to two lines with an ellipsis and the artist is single-line ellipsized; the full title/artist remain available to assistive tech through the row button's `aria-label`, but there is no `title` tooltip for sighted phone users. Bounded row heights and no overflow were prioritised; acceptable trade-off.
* **Empty queue header:** the "Suggested tracks" heading with the "Ranked by fit. Tap a track to audition..." subtitle is still shown above the empty-state panel (e.g. "No analyzed songs to blend from yet"), where "Ranked by fit" is not yet meaningful. Harmless copy polish opportunity.
* **Long error toast:** the server's append-failure explanation makes the add-error toast ~6 lines tall; on a 1000 px-tall window it overlays the lower-right rows (including the just-failed +) until dismissed or auto-dismissed. Dismiss button and auto-dismiss are present, and the + is re-enabled underneath; acceptable for a transient error.
* **Hover on touch:** the row play disc turns purple on hover; in touch emulation a tapped + can leave the row looking hovered. It is not confused with playback because the equalizer/rail/`is-playing` state is absent.

## Limitations

* No Postgres, real media server, neural fingerprint, IVFFlat index, or real audio extraction is exercised here; `/api/demo` and the audio stream are harness stubs with realistic contracts. The real append path is covered by `service` unit tests with mocked media-server modules and by core unit tests, not end-to-end against Jellyfin/Emby/Plex/Navidrome/Lyrion.
* The core shell is rendered from the real templates, but only the sidebar/plugin-menu/theme/server-picker/scope-chip scripts and endpoints needed by the layout are present. Other sidebar links resolve to `url_for` stubs (`/__stub/...`) and return placeholder text; auth is disabled and the user is an admin; global search/filters/notifications are not loaded.
* `plugin.api.config` is real (so limits/fallbacks come from core config), but `NEURAL_FINGERPRINT_ENABLED` and `/api/demo` behaviour are driven by the scenario, not by config/env.
* The embedding scan is served by an in-memory fake cursor that ignores SQL; it validates the service's row handling/ranking, not SQL correctness. Index-neighbour path is not exercised (stub returns no neighbours so the scan fallback always runs).
* One scenario is global per harness process; scenarios reset mutable playlists and logs.
* Browser coverage is Edge/Chromium only (the installed engine); no Firefox/WebKit/Safari runs. Mobile is emulated at 390x844 with touch, not a physical device.
* This harness complements, and does not replace, the backend unit tests: the plugin's own
  `test/unit/test_playlist_suggestions_recommender.py`, `test_playlist_suggestions_routes.py`
  and `test_playlist_suggestions_service.py` in this repository, plus the companion core
  checkout's `test/unit/test_mediaserver_append_playlist.py` and
  `test/unit/test_plugin_page_scope.py`. The browser suite is the only end-to-end UI
  evidence; it runs against the dev harness, not a deployed core instance.
