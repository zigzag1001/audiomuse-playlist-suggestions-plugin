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

### Supported servers contract on stock core

The plugin runs on **stock AudioMuse-AI v3.8.4** (and is v3.8.3-compatible: `plugin.json`
keeps `min_core_version` `3.8.3`). No core changes, custom routes or custom helpers are
needed or assumed. In particular:

* **Supported types: Navidrome, Jellyfin, Emby and Plex; Lyrion is not supported.**
  `service.SUPPORTED_SERVER_TYPES = {'navidrome', 'jellyfin', 'emby', 'plex'}` and
  `service.server_options()` lists only rows of those types. An explicit Lyrion (or any
  other unsupported) server id/name is rejected with HTTP 400 `unsupported_server`; an
  install with no supported server answers 400 `supported_server_required`. Default
  selection is the default supported server, else the first supported server.
* **Append routes through the matching stock provider backend.** `service.add_song`
  translates the catalogue id to the provider song id, then calls
  `_append_track(server_type, playlist_id, provider_song_id)`, which uses the stock private
  helpers and treats each truthy/falsy result as success/failure:
  * Navidrome: `service.navidrome_backend._add_to_playlist(playlist_id, [provider_song_id])`
  * Jellyfin: `service.jellyfin_backend._add_items_to_playlist(playlist_id, [provider_song_id])`
  * Emby: `service.emby_backend._emby_user_id()` and `_emby_headers_from_creds()` (a
    truthy user id and `X-Emby-Token` header are required), then
    `_add_items_to_playlist(playlist_id, [provider_song_id], user_id, headers)`
  * Plex: `service.plex_backend._machine_identifier()`, then
    `_add_items(playlist_id, [provider_song_id], machine_id)`

  Stock core has no public append API; the harness therefore imports the real stock backend
  modules first and then replaces all four module variables on `service` with in-memory
  stubs (see the layer table below).
* **Jellyfin, Emby and Plex are verified against mocks/fakes only.** Navidrome is the
  default, most-exercised path in the existing suite. The new provider support is covered
  by automated browser tests against in-memory backend stubs plus unit tests with mocked
  backends; **it has not been tested against live Jellyfin, Emby or Plex servers**.
* **Stock page shell.** `__init__._render_page` calls
  `plugin_api.render_page(body, title=None, active='plugins')`. Stock v3.8.4 maps
  `plugins` to catalogue scope, so the core shell may render its own sidebar server picker
  and a `Catalogue` scope chip on this page when two or more servers are configured; those
  are core-owned chrome, not plugin controls, and the browser tests do not depend on them.
  There is no in-page server dropdown in the plugin. The plugin's own UI reads the
  `audiomuse_selected_server` localStorage choice when it matches one of its configured
  supported servers (or an explicit `?server=`), and sends `server` on its API calls. With
  two or more supported servers it also shows its own read-only server pill.

Both tools resolve the core checkout root from the same two sources, in this order:

1. `AUDIOMUSE_CORE` environment variable - a path to the AudioMuse-AI checkout root
2. default: the sibling checkout `..\AudioMuse-AI` next to this repository root

The harness additionally accepts `--core PATH` / `--core=PATH`, which takes precedence
over both (the browser runner has no `--core` flag; set `AUDIOMUSE_CORE` or use the sibling
checkout). A missing or incomplete core root stops startup with an error naming the missing
entries and explaining how to set `AUDIOMUSE_CORE`.

The harness runs the **real plugin code** and the **real core page shell**, and replaces
only the heavy backend edges (database, media server, IVF index, `/api/demo`, audio
stream) with small in-memory fakes. That means the pages, JSON API, ranking, error
mapping, server scoping and the core plugin layout are all exercised for real.

| Layer | Real or stub? |
| --- | --- |
| Core `plugin/api.py` `render_page`, real core `templates/plugin_page.html` -> `includes/layout.html` | **Real**, from the stock core checkout (`$AUDIOMUSE_CORE/templates`, `$AUDIOMUSE_CORE/static`: `style.css`, `menu.css`, `menu.js`, `server_selector.js`, sidebar; any sidebar server picker or `Catalogue` scope chip is stock core chrome) |
| `plugins/playlist_suggestions/__init__.py` blueprint, routes and validation | **Real**, from this repository (loaded through the real `register(ctx)` and the `audiomuse_plugins` namespace package pointed at `<this repo>/plugins`) |
| `service.py` (playlist normalisation, profile, exclusions, ranking orchestration, supported-server selection, append routing to the provider backend, idempotency, error mapping) | **Real** |
| `recommender.py` (profile centroid, cosine fit, artist cap, duplicate suppression) | **Real** |
| `plugins/playlist_suggestions/templates/playlist_suggestions.html`, `plugins/playlist_suggestions/static/playlist_suggestions.css`, `plugins/playlist_suggestions/static/playlist_suggestions.js` | **Real**, from this repository (served from the blueprint's `/assets` static route) |
| `plugin.api.list_servers` / `use_server` / `get_tracks_by_ids` / `get_db` | Stubbed: scenario servers, contextvar scope, mock catalogue, fake cursor serving float32 embeddings |
| `tasks.mediaserver.get_all_playlists` / `get_playlist_track_ids` | Stubbed: in-memory playlists per scenario server |
| `tasks.mediaserver.navidrome._add_to_playlist(playlist_id, item_ids, user_creds=None)` (via `service.navidrome_backend = _NavidromeStub()`) | Stubbed: records `state.appends` `{server, playlist_id, item_ids}` and `state.backend_calls` `{backend:'navidrome', playlist_id, item_ids}`, mutates the in-memory playlist, returns truthy/falsy. The real stock module is imported by the plugin first, then replaced on `service` |
| `tasks.mediaserver.jellyfin._add_items_to_playlist(playlist_id, item_ids)` (via `service.jellyfin_backend = _JellyfinStub()`) | Stubbed: same append recording/mutation with `backend:'jellyfin'` |
| `tasks.mediaserver.emby` helpers (via `service.emby_backend = _EmbyStub()`): `_emby_user_id()`, `_emby_headers_from_creds()`, `_add_items_to_playlist(playlist_id, item_ids, user_id, headers)` | Stubbed: returns a stable truthy user id (`mock-emby-user`) and `{'X-Emby-Token': 'mock-emby-token'}`; the add helper requires both and records/mutates with `backend:'emby'` |
| `tasks.mediaserver.plex` helpers (via `service.plex_backend = _PlexStub()`): `_machine_identifier()`, `_add_items(playlist_id, item_ids, machine_id)` | Stubbed: returns a stable truthy machine id (`mock-plex-machine-id`); the add helper requires it and records/mutates with `backend:'plex'` |
| `tasks.mediaserver.registry.*` | Stubbed: identity canonical ids, `translate_ids` restricted to the selected server's catalogue/playlists, `availability_sql` returns `1=1` |
| `tasks.ivf_manager.find_nearest_neighbors_by_vector` | Stubbed to `[]`, so the real embedding-scan fallback runs |
| `app_server_context.resolve_request_server_id` | Stubbed: resolves `server` query/body against the scenario servers |
| `POST /api/demo` and `GET /api/recording_search/play/<id>` | Stubbed by the harness (real timing/null/503/500 behaviour, real 3 s WAV audio) |
| Every other core `/api/*` route, Postgres, music servers, neural fingerprints | Not present |

## Prerequisites

* A companion **stock AudioMuse-AI core checkout** containing `config.py`, `plugin/api.py`,
  `tasks/`, `templates/plugin_page.html` and `static/`. The certification run uses stock
  **v3.8.4** (`APP_VERSION = "v3.8.4"`); the plugin is v3.8.3-compatible and no core files
  are changed. By default this is the sibling checkout `..\AudioMuse-AI` next to this
  repository; otherwise set `AUDIOMUSE_CORE` (e.g.
  `$env:AUDIOMUSE_CORE = 'D:\src\AudioMuse-AI'`). Nothing in the core checkout is modified
  by the harness or browser suite, and the core's own `plugins/` folder is not needed (it
  may even be absent).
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
from, the core templates/static folders, and the `tasks` stubs in use:
`mediaserver.get_all_playlists/get_playlist_track_ids`; append backends via
`service.*_backend`: `navidrome._add_to_playlist`, `jellyfin._add_items_to_playlist`,
`emby._add_items_to_playlist` (+ `_emby_user_id`/`_emby_headers_from_creds`),
`plex._add_items` (+ `_machine_identifier`); `mediaserver.registry.*`; and
`ivf_manager.find_nearest_neighbors_by_vector`. If the core root is missing or incomplete,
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
| `GET /__harness/state` | current scenario, in-memory playlists, recorded requests, `appends`, `backend_calls` (which provider stub handled each append), demo calls, counters |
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
| `normal` | Two Navidrome servers (`srv-home` "Living Room" default, `srv-office` "Office Navidrome"): four playlists on the default server, two on Office, 20 ranked songs on the default, mixed demo availability |
| `single_server` | Only the default Navidrome server: plugin server pill hidden; tests assert the plugin-owned pill/requests and do not depend on core-owned chrome |
| `providers` | Multi-provider: `srv-home` "Living Room" (Navidrome, default) plus `srv-jellyfin` "Cinema Jellyfin", `srv-emby` "Studio Emby" and `srv-plex` "Attic Plex" (one playlist and five candidates each) and an unsupported `srv-lyrion` "Old Lyrion" row. Used by tests `41`-`43`; Lyrion is filtered from the plugin's server list and rejected by its API |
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

* **Servers (all scenarios except `providers`)**: `srv-home` "Living Room"
  (`server_type: navidrome`, default) and `srv-office` "Office Navidrome"
  (`server_type: navidrome`, non-default), except `single_server` which keeps only
  `srv-home`. These are the only Navidrome-only fixtures used by tests `01`-`40`.
* **`providers` scenario servers**: `srv-home` "Living Room" (Navidrome, default) plus
  `srv-jellyfin` "Cinema Jellyfin" (`jellyfin`), `srv-emby` "Studio Emby" (`emby`),
  `srv-plex` "Attic Plex" (`plex`) and `srv-lyrion` "Old Lyrion" (`lyrion`, unsupported and
  given no playlists/candidates). Lyrion is never listed by the plugin; the other three
  are listed and selectable.
* **Provider playlists (`providers` scenario)**
  * `srv-jellyfin` / `pl-jellyfin` "Cinema Favourites" - 6 analyzed seeds `jf-s01`..`jf-s06`, 5 candidates `jf-3001`..`jf-3005`.
  * `srv-emby` / `pl-emby` "Studio Sessions" - 6 analyzed seeds `em-s01`..`em-s06`, 5 candidates `em-4001`..`em-4005`.
  * `srv-plex` / `pl-plex` "Attic After Hours" - 6 analyzed seeds `px-s01`..`px-s06`, 5 candidates `px-5001`..`px-5005`.

  Each provider has exactly one playlist, so selecting that server auto-selects it; the
  real recommender returns all 5 candidates ranked by fit and `+` appends the clicked
  provider song id to that provider's in-memory playlist only.
* **Default-server (`srv-home`) playlists**
  * `pl-focus` "Deep Focus Flow" - 42 tracks (38 analysed seeds + 4 unanalysed), 20 candidates -> 12 suggestions at limit 12, 20 at limit 24.
  * `pl-empty` "Sunday Morning Coffee" - 0 tracks -> `empty_playlist`.
  * `pl-unanalysed` "Unanalysed Roadtrip" - 12 unanalysed tracks -> `no_analysis`.
  * `pl-full` "Everything Already In Here" - 62 tracks, every candidate already present -> `no_candidates`.
* **Office-server (`srv-office`) playlists**: `pl-office` "Office Ambience" (8 seeds, 6 candidates `off-2001`..`off-2006`) and `pl-office-empty` "Lunch Break Queue".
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
then stops the harness. A full run takes roughly 80-100 s. The runner's startup lines print
the plugin repo, the exact plugin file loaded, the core root used, the Python interpreter
and the artifact directory; the harness's own startup lines additionally list the `tasks`
stubs (run the harness directly, or check them in the health/state output).

The **multi-provider stock-core recertification** used this command against the sibling
**stock AudioMuse-AI v3.8.4** checkout (`APP_VERSION = "v3.8.4"`, no core changes) with the
real plugin from this repository: **43/43 tests passed in 80.0 s**, producing 39
screenshots plus the report. The report records the run timestamp (`at`), `pluginRepo`,
`harnessPath`, `coreRoot`, `coreVersion`, `harness` URL, Edge path, artifact directory,
`durationMs` / `durationSeconds`, per-test results, and SHA-256 hashes of the six plugin
production files (`pluginSha256`) and the stock core contract files used (`coreSha256`:
`config.py`, `plugin/api.py`, `layout.html`, `plugin_page.html`, `server_selector.js`,
`tasks/mediaserver/navidrome.py`, `tasks/mediaserver/jellyfin.py`,
`tasks/mediaserver/emby.py`, `tasks/mediaserver/plex.py`). The hashes tie the committed
report to the on-disk production files; rerun the suite after any production change. The
previous Navidrome-only build recorded 40/40 in 91.6 s with 36 screenshots.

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

### Coverage (43 tests)

| Area | Tests |
| --- | --- |
| Shell, theme, layout | `01` real stock core page shell (`active='plugins'`) + plugin page clean load: title, single `h1`, plugin/core CSS, hero, active Plugins submenu, plugin server pill + default Navidrome server, idle state, no overflow. Asserts plugin-owned chrome only, not core sidebar picker/Catalogue chip; `02` sidebar open + dark toggle via real `menu.js`, persists across reload; `33`/`34` prefers-color-scheme dark, list/player/added + toggling back to light; `28` single Navidrome server: plugin server pill hidden, yet every request still carries the server id (core chrome not asserted) |
| Playlists | `03` error -> Try again recovers; `04` empty list; `05` single playlist auto-selects + persists; `26` auto-restore after reload, stale saved id ignored; `27` Office Navidrome scoping via `audiomuse_selected_server` **and** a fresh `?server=srv-office` page (playlists, suggestions, demo, audio, add, other server untouched) |
| Suggestions | `06` ranking/order/fits/chips/summary/footer/long+special text; `07` Show more (limit 12 -> 24, appends to 20, hides when exhausted); `08` error -> Retry; `09` `empty_playlist` / `no_analysis` / `no_candidates` copy + actions; `25` Refresh suggestions re-reads playlist, excludes the newly added song and updates analyzed count; Refresh playlists keeps selection/rows |
| Playback | `10` click row -> demo POST -> real WAV plays, row highlight, mini-player; `11` same-row pause/resume, mini-player toggle + stop; `12` switching rows while playing; `13` audio `ended` resets; `14` audio stream failure -> friendly toast + reset; `37` clicking the same row while its lookup is pending cancels and never fetches audio; `40` Show more while playing keeps playback + playing row, appended row can take over |
| Demo fallback | `15` null times (nav-1007) and invalid times (nav-1008) -> `Opening preview`, `start=0&seconds=30`; `16` 503 neural disabled -> preview, lookup cached per song (2 demo calls for 3 plays); `17` 500 and `demo_null` -> preview |
| Add | `18` + posts exact `{playlist_id,item_id,server}`, marks added, count 42->43, no demo/audio request, playback stays idle; `19` add while playing keeps playback/audio, adds row; `20` `already_present` -> added + explanatory toast, no media-server append; `21` add error -> + re-enabled, error toast, count unchanged, retry succeeds; `22` slow: loading chrome, disabled controls, two concurrent adds -> 44, double-click guard sends 2 requests; `38` add finishing after switching playlists names the real target playlist, new view untouched, switching back shows added song excluded + count 43/analyzed 39 |
| Providers (Jellyfin / Emby / Plex; Lyrion) | `41` Jellyfin: fresh `?server=srv-jellyfin` -> pill `Cinema Jellyfin`, only `pl-jellyfin` listed and auto-selected, 5 ranked rows, `+` posts `{playlist_id:'pl-jellyfin', item_id:'jf-3001', server:'srv-jellyfin'}`, `state.appends` and `state.backend_calls` show the **jellyfin** stub, in-memory playlist 6->7, default/other provider playlists untouched; `42` Emby: `?server=srv-emby` -> `Studio Emby` / `pl-emby` / `em-4001`, **emby** stub called with truthy user id + `X-Emby-Token`; `43` Plex: `?server=srv-plex` -> `Attic Plex` / `pl-plex` / `px-5001`, **plex** stub called with the machine id, **plus Lyrion rejected**: `GET /api/playlists?server=srv-lyrion` -> 400 `unsupported_server` ("Lyrion is not supported"), and the `?server=srv-lyrion` page falls back to default `Living Room`, lists only its 4 playlists and never sends a plugin API request with `srv-lyrion` |
| Rapid switching | `23` slow: click row A (1.2 s lookup) then row B (0.35 s); B plays, stale A never requests audio or hijacks state; switching while playing moves playback; `24` slow: select pl-focus then pl-empty; stale pl-focus suggestions never overwrite the newer empty state |
| Input safety / a11y | `29` hostile title/artist/album + playlist name render literally, create no nodes, `window.__psiXss` stays undefined, toast/summary/options safe; `35` Tab focus-visible outline, Enter plays, Space pauses/resumes, Tab to +, Enter adds without stopping playback, focus returns to row after stop, live regions present; `36` every visible button has an accessible name, decorative SVGs `aria-hidden`, `type=button`, single `h1`; `39` `prefers-reduced-motion` disables equalizer/toast/player/row animations while playback still works |
| Responsive | `30` long titles on desktop: wrap, no clipping, no overlap, no page overflow; `31` long titles at 390 px; `32` mobile 390x844: idle/list/playing/added, no horizontal scroll, + targets >= 38x38 CSS px, player + controls fit the viewport, tap pause/resume/stop, toast inside viewport |

Tests `22` and `38` are also regression tests for the two add-flow defects found and fixed
during this build (see below).

## Artifacts

All in this repository at `plugins/playlist_suggestions/dev/artifacts/` (regenerated by
each full test run: 39 screenshots + `ui-test-report.json` = 40 files; the report lists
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
| `desktop-light-04-sidebar-open.png`, `desktop-light-11-sidebar-open.png` | Real sidebar open: full nav, active Plugins submenu, the stock core's own sidebar server picker and `Catalogue` scope chip (stock v3.8.4 chrome), and the plugin's read-only `Server: Living Room` pill in the page |
| `desktop-light-05-all-20-suggestions.png` | After Show more: 20 rows, button hidden |
| `desktop-light-06-playing.png` | Demo playing: glowing row, equalizer, mini-player with `Demo` pill and progress |
| `desktop-light-07-opening-preview.png`, `desktop-light-08-opening-preview-503.png` | Fallback playback labelled `Opening preview` (null times / 503) |
| `desktop-light-09-added.png` | Playing row + added row (green check, `Added` chip, toast, track count 43) |
| `desktop-light-10-single-server.png` | Single-server install on stock core: no plugin server pill and no core picker/scope chip; requests still carry `server=srv-home` |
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
| `provider-01-jellyfin-added.png` | `providers` scenario on `?server=srv-jellyfin`: plugin pill `Server Cinema Jellyfin`, playlist `Cinema Favourites`, 7 tracks / 6 analyzed, 5 picks, `Cinema Lights` marked `Added`, success toast; the append was handled by the Jellyfin stub |
| `provider-02-emby-added.png` | Same flow on `?server=srv-emby`: pill `Server Studio Emby`, `Studio Sessions`, `Studio Floor` added; append handled by the Emby stub |
| `provider-03-plex-added.png` | Same flow on `?server=srv-plex`: pill `Server Attic Plex`, `Attic After Hours`, `Attic Static` added; append handled by the Plex stub |
| `ui-test-report.json` | Run timestamp (`at`), plugin repo, harness path, `coreRoot`, `coreVersion`, harness URL, Edge path, artifact directory, `durationMs`/`durationSeconds`, total/passed/failed, pass/fail per test with duration, failure messages, screenshot list, and `pluginSha256`/`coreSha256` fingerprints of the production files exercised |

## Defects found during browser verification

### Multi-provider recertification (Navidrome + Jellyfin + Emby + Plex; Lyrion unsupported)

After the plugin moved from Navidrome-only to Navidrome/Jellyfin/Emby/Plex (Lyrion still
unsupported) and the append flow was split into four stock-backend adapters, the harness,
mock data and browser suite were updated and the full suite was rerun against the stock
core: **43/43 passed** (see `ui-test-report.json`). No production defect was found in this
build. The changes were harness/test/doc-only:

* `harness.py` now stubs all four backend module variables the service routes to instead of
  only `service.navidrome_backend`:
  * `_NavidromeStub._add_to_playlist(playlist_id, item_ids, user_creds=None)`
  * `_JellyfinStub._add_items_to_playlist(playlist_id, item_ids)`
  * `_EmbyStub._emby_user_id()` -> `'mock-emby-user'`, `_emby_headers_from_creds()` ->
    `{'X-Emby-Token': 'mock-emby-token'}`, `_add_items_to_playlist(playlist_id, item_ids, user_id, headers)`
  * `_PlexStub._machine_identifier()` -> `'mock-plex-machine-id'`,
    `_add_items(playlist_id, item_ids, machine_id)`

  Every adapter goes through one in-memory helper that records `state.appends` as
  `{server, playlist_id, item_ids}` (unchanged shape) and mutates only the bound server's
  in-memory playlist. `state.backend_calls` additionally records `{backend, playlist_id,
  item_ids}`, so the new tests prove the Jellyfin/Emby/Plex adapter was the one invoked,
  not merely that some append happened.
* `mock_data.py` adds a `providers` scenario: the default Navidrome `srv-home` "Living Room"
  plus `srv-jellyfin` "Cinema Jellyfin", `srv-emby` "Studio Emby", `srv-plex` "Attic Plex"
  (one playlist and five candidates each) and a `srv-lyrion` "Old Lyrion" row with no
  playlists. Existing scenarios (`normal`, `single_server`, ...) still use only the two
  Navidrome servers, so the 40 existing tests needed no changes in this round.
* Tests `41`-`43` were added for the new providers; `43` also covers Lyrion rejection and
  fallback. The suite total is now **43** and artifacts are 39 screenshots + report.
* `test/ui/run_ui_tests.js` report fingerprints now also include the stock
  `tasks/mediaserver/jellyfin.py`, `emby.py` and `plex.py` backend files in `coreSha256`.

Limitation of this evidence: the Jellyfin, Emby and Plex flows were exercised only against
the in-memory fake backends above (plus unit tests with mocks). No live Jellyfin, Emby or
Plex server was available, so real authentication, endpoint quirks and provider playlist
item shapes remain unverified by this suite. Lyrion is intentionally unsupported.

### Earlier: stock-core migration verification (Navidrome-only build, 40/40)

After the plugin moved to Navidrome-only and the companion core was restored to stock
v3.8.4, the suite was rerun against the real plugin and stock core: **40/40 passed** (see
`ui-test-report.json`). No production defect was found in the new build. The migration
changes were harness/test-only:

* `harness.py` now stubs `mediaserver.get_all_playlists` / `get_playlist_track_ids`, the
  stock Navidrome backend via `service.navidrome_backend = _NavidromeStub()` with
  `_add_to_playlist(playlist_id, item_ids, user_creds=None)`, `mediaserver.registry.*` and
  `ivf_manager`; appends are still recorded as `state.appends`.
* `mock_data.py` scenarios configure two Navidrome servers: `srv-home` "Living Room"
  (default) and `srv-office` "Office Navidrome" (previously Jellyfin). Server ids used by
  the request assertions are unchanged.
* Tests `01`, `27` and `28` no longer assert the core-owned sidebar picker, scope chip or
  `multi-server` body class. `27` asserts the plugin's own `audiomuse_selected_server`
  selection and additionally a fresh `?server=srv-office` page; `28` asserts the
  plugin-owned pill and request scoping only. `20`'s message now names the Navidrome append
  helper.

Observation (not a defect): stock v3.8.4 renders its core sidebar server picker and a
`Catalogue` scope chip on the plugin page when two or more servers exist (the stock layout
maps `active='plugins'` to catalogue scope). Those are core-owned chrome; the plugin's own
server choice still comes from localStorage / `?server=` and is sent on every API call.
Because the browser tests assert plugin-owned UI rather than that core chrome, they are
not tied to the v3.8.4-only picker/chip markup.

### Earlier defects (fixed)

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
titles; mobile idle/list/playing/added/long titles; empty, error, loading and XSS states;
the new Jellyfin, Emby and Plex provider `Added` states.

Strengths:

* Distinct, cohesive identity (indigo/cyan gradient hero, instrument-art illustration, matching icon tiles) that still sits comfortably inside the core AudioMuse shell; reads as a first-party page rather than a bolted-on plugin.
* Clear three-step mental model in the hero ("Pick a playlist -> Tap a track to audition -> Add the keepers with +") reinforced by the "How the blend works" idle guide and the "Now blending" summary strip (tracks vs analyzed, plain-language fit explanation).
* Ranked rows scan well: rank, play affordance, title, artist/album, BPM/energy/key chips, fit % with a miniature bar and tier colour, then a clearly separated circular +. The 100% -> 13% range reads naturally; missing metadata degrades to just fewer chips (no empty pills).
* State changes are unmistakable: playing row gets an accent rail, tinted background, purple equalizer button and animated bars; added row turns the + into a green check with an `Added` chip while keeping the row playable; errors use a red-tinted inline alert / toast; the mini-player uses a dark glass card with a cyan `Demo` pill vs amber `Opening preview` pill, so the fallback is honestly labelled.
* Long content degrades gracefully: desktop wraps titles to two lines and ellipsizes artist/album with separators; the summary name wraps to three lines without pushing the Refresh button; long playlist names ellipsize in the native select; mobile clamps titles to two lines and hides album/energy chips, keeping the + target and fit visible.
* Dark theme is genuinely themed (not an inverted afterthought): cards, rows, chips, toast, player and empty/error panels all follow the dark palette with good text contrast; toggling from the real core sidebar re-themes the plugin and persists across reload. The sidebar-open view confirms the stock core's sidebar picker and `Catalogue` scope chip, the active Plugins submenu and the plugin's own server pill line up with the core layout.
* Error and recovery paths look designed, not accidental: inline playlist alert with Try again, queue error with Retry, add error toast with the + visibly re-enabled, audio failure toast with player hidden.
* Provider parity: the Jellyfin, Emby and Plex `Added` screenshots show the same page layout with only the server pill, playlist and tracks changing (`Server Cinema Jellyfin` / `Cinema Favourites` / `Cinema Lights`, `Server Studio Emby` / `Studio Sessions` / `Studio Floor`, `Server Attic Plex` / `Attic After Hours` / `Attic Static`), the green added row and success toast, and `7 tracks` / `6 analyzed`. Lyrion is never offered as a selectable plugin server.
* Mobile composition (390 px): everything stays inside the viewport (no horizontal scroll); touch targets for + and player controls are ~40 px; the mini-player stays docked at the bottom above the safe-area inset; the toast stacks above it when playing.

Non-blocking observations (not defects, none fixed):

* **Core shell:** on a phone, the floating core hamburger button (`.menu-toggle`, fixed top-left) overlaps the top-left of plugin cards once the page is scrolled (visible over the "Now blending" icon in the mobile playing/added shots). This comes from the pre-existing core layout, not plugin CSS; other pages should behave the same. Worth a core-level look if it bothers anyone.
* **Mobile long titles:** long titles are clamped to two lines with an ellipsis and the artist is single-line ellipsized; the full title/artist remain available to assistive tech through the row button's `aria-label`, but there is no `title` tooltip for sighted phone users. Bounded row heights and no overflow were prioritised; acceptable trade-off.
* **Empty queue header:** the "Suggested tracks" heading with the "Ranked by fit. Tap a track to audition..." subtitle is still shown above the empty-state panel (e.g. "No analyzed songs to blend from yet"), where "Ranked by fit" is not yet meaningful. Harmless copy polish opportunity.
* **Long error toast:** the server's append-failure explanation makes the add-error toast ~6 lines tall; on a 1000 px-tall window it overlays the lower-right rows (including the just-failed +) until dismissed or auto-dismissed. Dismiss button and auto-dismiss are present, and the + is re-enabled underneath; acceptable for a transient error.
* **Hover on touch:** the row play disc turns purple on hover; in touch emulation a tapped + can leave the row looking hovered. It is not confused with playback because the equalizer/rail/`is-playing` state is absent.

## Limitations

* **Supported servers; Lyrion unsupported.** Only rows whose `server_type` is `navidrome`, `jellyfin`, `emby` or `plex` are listed. An explicit Lyrion (or other unsupported) server id/name is rejected with HTTP 400 `unsupported_server`, and an install with none of the four supported types answers 400 `supported_server_required`. Lyrion playlists cannot be listed or edited by this plugin. The browser suite covers Lyrion rejection/fallback in the `providers` scenario; installs with no supported server at all are covered by the plugin's unit tests, not by these browser tests.
* **Jellyfin, Emby and Plex support is untested against live servers.** Everything here runs against in-memory fakes: the Jellyfin/Emby/Plex append flows are exercised through the real `service.add_song`/`_append_track` and the real page/JS against `_JellyfinStub`, `_EmbyStub` and `_PlexStub` only. Real Jellyfin/Emby/Plex authentication, API versions, playlist item bodies/IDs and error responses were not exercised; unit tests use mocked backends too. Navidrome is likewise only tested against `_NavidromeStub`, not a live Navidrome server.
* No Postgres, real media server (Navidrome, Jellyfin, Emby or Plex), neural fingerprint, IVFFlat index, or real audio extraction is exercised here; `/api/demo` and the audio stream are harness stubs with realistic contracts. The append flow for each provider ends at its in-memory backend stub, which records appends/backend calls and mutates the in-memory playlist; the stock helpers' real HTTP/Subsonic/Jellyfin/Emby/Plex requests are not made.
* The core shell is rendered from the real stock templates/scripts, but only the sidebar/plugin-menu/theme scripts and endpoints needed by the layout are present. The core's sidebar server picker and any scope chip are stock chrome rendered from the harness's scenario server list; the plugin does not configure or require them. Other sidebar links resolve to `url_for` stubs (`/__stub/...`) and return placeholder text; auth is disabled and the user is an admin; global search/filters/notifications are not loaded.
* `plugin.api.config` is real (so limits/fallbacks come from core config), but `NEURAL_FINGERPRINT_ENABLED` and `/api/demo` behaviour are driven by the scenario, not by config/env.
* The embedding scan is served by an in-memory fake cursor that ignores SQL; it validates the service's row handling/ranking, not SQL correctness. Index-neighbour path is not exercised (stub returns no neighbours so the scan fallback always runs).
* One scenario is global per harness process; scenarios reset mutable playlists and logs.
* Browser coverage is Edge/Chromium only (the installed engine); no Firefox/WebKit/Safari runs. Mobile is emulated at 390x844 with touch, not a physical device.
* This harness complements, and does not replace, the backend unit tests: the plugin's own
  `test/unit/test_playlist_suggestions_recommender.py`, `test_playlist_suggestions_routes.py`
  and `test_playlist_suggestions_service.py` in this repository. The browser suite is the
  only end-to-end UI evidence; it runs against the dev harness, not a deployed core
  instance. The sibling core checkout is stock and is not modified or required to carry
  playlist-suggestions tests.
