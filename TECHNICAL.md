# Playlist Suggestions - Technical Reference

Detailed documentation for the Navidrome-only Playlist Suggestions plugin:
compatibility and limitations, installation internals, how recommendations are
calculated, how songs are appended, demo playback, troubleshooting, tests and
development. For the quick overview and installation steps, see
[README.md](README.md).

This repository is the plugin's standalone source tree and its own
single-plugin AudioMuse-AI catalog. `manifest.json` lists only Playlist
Suggestions and points at the root `plugin.json`, whose `sourceUrl` and md5
`checksum` point at the release zip in `dist/` on `raw.githubusercontent.com`.

The playlist is edited in place: adding a song never clears, reorders, deletes
or recreates the playlist.

Screenshots from the browser test harness (mock playlists and mock audio; the
real plugin routes, ranking code, template, CSS and JavaScript are running) are
in [`plugins/playlist_suggestions/dev/artifacts/`](plugins/playlist_suggestions/dev/artifacts/).
See [`plugins/playlist_suggestions/dev/README.md`](plugins/playlist_suggestions/dev/README.md)
for how to launch the preview and the full set of states.

## Compatibility and limitations

### Navidrome only

This plugin supports **Navidrome** servers only. Jellyfin, Emby, Plex and Lyrion
are not supported.

- Only servers whose `server_type` is `navidrome` are offered to the page.
- An explicit request for a non-Navidrome server is rejected with HTTP 400 and
  code `unsupported_server`.
- If no Navidrome server is configured, playlist/suggestion/add requests return
  HTTP 400 with code `navidrome_required` and a message asking you to add a
  Navidrome server in **Settings > Servers**.
- When no server is specified, the plugin picks the default server if it is
  Navidrome; otherwise it picks the first configured Navidrome server.

### AudioMuse-AI 3.8.3 or newer, stock core

The catalog entry declares `"min_core_version": "3.8.3"`. The plugin runs on
stock AudioMuse-AI v3.8.3/v3.8.4 with no modified core files:

- It uses the documented `plugin.api` helpers and stock core routes.
- It appends through the existing Navidrome backend helper in
  `tasks/mediaserver/navidrome.py`.
- Its page uses the stock `plugin.api.render_page(body, title=None, active='plugins')`
  call. It does not ask the core layout for a per-server scope.

### Multiple Navidrome servers

The plugin page uses the stock `active='plugins'` layout, which the core maps to
the **Catalogue** scope. With two or more servers configured, stock
AudioMuse-AI still renders its sidebar server picker and a "Catalogue" scope
chip on this page. The picker writes the chosen server id to
`localStorage["audiomuse_selected_server"]` and reloads; the plugin reads that
choice only when it matches one of its Navidrome servers. Selecting a
non-Navidrome server in the sidebar therefore does not make the plugin use it.

To choose among several Navidrome servers explicitly, open the plugin with a
server query parameter:

```text
/plugins/playlist_suggestions/?server=<server-id-or-display-name>
```

The `?server=` parameter accepts a Navidrome server id or display name and
selects it for the page config and API calls unless the browser already has a
different stored Navidrome choice, which takes precedence. There is no
plugin-specific server dropdown; with a single Navidrome server no choice is
needed and the core hides its picker and scope chip.

### Reliance on Navidrome's existing helper

The stock core has no public append function for plugins, but its Navidrome
backend already implements the non-destructive append primitive
`_add_to_playlist`. That helper is internal (its name starts with an
underscore), not part of the core's documented plugin API. It exists in stock
v3.8.3 and v3.8.4 and is exercised by the plugin's tests and browser suite
against those layouts; a future core release could change it. If the helper is
missing, adding a song fails with HTTP 501 and code `append_unsupported` rather
than falling back to replacing the playlist.

See [Adding a song](#adding-a-song) for the exact Navidrome call and its
visibility caveat.

### Other requirements

- At least one analyzed song in the chosen playlist. Neural fingerprint data is
  optional and only needed for real chorus/drop demos.
- No extra pip packages. The manifest declares the Flask target and no
  requirements.

## Install and release layout

- `manifest.json` is the repository catalog: `{"plugins": [ ... ]}` with one
  entry for `playlist_suggestions` whose `pluginUrl` is the raw root
  `plugin.json`.
- `plugin.json` holds identity, target, version list, `min_core_version`, raw
  `sourceUrl` and md5 `checksum`.
- `dist/playlist_suggestions-0.2.0.zip` is the release package. It contains
  `__init__.py`, `service.py`, `recommender.py`, the template and the CSS/JS;
  developer files and screenshots are not shipped.

### Add the repository

1. Sign in as an admin and open **Plugins > Repositories**.
2. Add:

   ```text
   https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main/manifest.json
   ```

3. Open **Catalog**, refresh if needed, install **Playlist Suggestions**, then
   **Apply now (restart)**.

### Local or self-hosted testing

To test local edits without pushing to GitHub, rebuild the manifests and zip
against a served folder and add that folder as the repository instead:

```powershell
# From this repository's root
python scripts/build_catalog.py --base-url http://127.0.0.1:8000
python -m http.server 8000
```

Then add `http://127.0.0.1:8000/manifest.json` under **Plugins > Repositories**.
For Docker or another machine, use an address the AudioMuse-AI container can
reach, for example `--base-url http://192.168.20.10:8000`; inside a container
`127.0.0.1` is the container itself.

After local testing, rebuild with the default raw URL before committing:

```powershell
python scripts/build_catalog.py
```

### Updating the plugin

1. Edit the runtime files under `plugins/playlist_suggestions/`.
2. Bump the version in `plugin.json` and add a new entry to `versions` (with the
   new `version`, `min_core_version` and `changelog`; `sourceUrl` and `checksum`
   are filled in by the build script).
3. Run `python scripts/build_catalog.py` with the default raw base URL. This
   writes `dist/playlist_suggestions-<version>.zip`, updates `plugin.json` and
   regenerates `manifest.json`.
4. Commit the source changes, `plugin.json`, `manifest.json` and the new zip
   under `dist/`, then push to `main`. The raw manifest URL stays the same.
5. In AudioMuse-AI, click **Refresh catalog**, then **Update** / **Reinstall**
   on the Catalog tab and apply the restart.

The build is deterministic: re-running it on unchanged sources produces the
same zip bytes and md5 checksum.

### Forks and renames

`scripts/build_catalog.py` defaults to
`https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main`.
If you fork or rename the repository, run it with your own raw URL once and
commit the rewritten `plugin.json` and `manifest.json`:

```powershell
python scripts/build_catalog.py --base-url https://raw.githubusercontent.com/<you>/<repo>/main
```

## Using the page

1. **Choose a playlist.** Use the dropdown in the *Pick a playlist* card. The
   list comes from your Navidrome server. The refresh button beside it reloads
   the list from that server.
2. **Review the blend.** The summary shows the playlist name, how many tracks it
   contains and how many of them have analysis that can be used for blending.
   The heading below explains that Fit % is each suggestion's average similarity
   to those analyzed songs.
3. **Click a song to hear it.** The row shows a loading state while AudioMuse-AI
   finds the demo and fetches the audio. When it starts, the row and the bottom
   player bar show the playing state and progress. Use the bar to pause, resume
   or stop; use the row again to pause/resume. Clicking a different row cancels
   the previous lookup and switches cleanly.
4. **Press + to add it.** The plus button sits at the far right of each row. It
   is a separate button from the audition area, so pressing + never starts
   playback. While the request is in flight it shows a spinner and is disabled;
   after success it becomes a green check marked *Added*. If Navidrome rejects
   the request, the button becomes clickable again and an inline error explains
   what to check.
5. **Keep going.** Add several songs in one pass; each add is independent. The
   existing suggestion list stays in place. Press **Refresh suggestions** to
   re-read the playlist and let the newly added songs influence the next blend,
   or **Show more** to widen the current request up to 50 suggestions.

Keyboard users can tab through the playlist controls, each row's audition
button and each separate + button. Errors and successful additions are
announced through an `aria-live` region. The layout supports light and dark
mode, reduced-motion preferences and small screens.

## How suggestions work

### 1. Read the playlist and build a taste profile

The plugin reads the playlist's track ids from the selected Navidrome server and
resolves them to AudioMuse-AI's canonical catalogue ids through the server
registry. It then loads each track's analysis embedding (`get_tracks_by_ids`)
and builds a profile from the usable embeddings:

- each seed embedding is L2-normalized;
- the unit vectors are averaged into a mean vector;
- the normalized mean is the **centroid**, used only to retrieve candidates;
- the **fit** of a candidate is its *actual mean pairwise cosine similarity* to
  every usable seed song:

  `fit = clip(mean(candidate_unit @ seed_vectors.T), -1, 1)`

This is deliberately not the dot product with the normalized centroid. A song
that sits close to many different songs in the playlist scores higher than a
song that is only close to one extreme. On the page, Fit % is
`round(fit * 100)` - it is a relative similarity score, not a probability.

If the playlist is empty, the page explains that there is nothing to match yet.
If none of its songs have a usable analysis embedding, the page asks you to run
an analysis. Unanalyzed songs are still excluded from recommendations by their
ids; when a row is present but has no embedding it does not contribute to the
profile.

### 2. Retrieve candidates

The primary path uses AudioMuse-AI's disk-paged audio IVF index, the same index
that powers *Playlist from Similar Song*. The request runs bound to the selected
Navidrome server, so the index's availability mask only returns tracks present
on that server. The plugin queries the index with the playlist centroid for a
candidate pool (at most 500 tracks, scaled with the requested limit and playlist
size).

If the index is unavailable, raises an error, or does not produce enough usable
candidates outside the playlist, the plugin falls back to a bounded database
scan:

- keyset-paged reads of `score` joined to `embedding` (2000 rows per page), with
  the same per-server availability filter used elsewhere in AudioMuse-AI;
- only the top candidates (at most 1000) are kept in a small heap, so memory
  does not grow with the size of the catalogue;
- the scan skips malformed, wrong-dimension, zero-norm, existing and duplicate
  songs as it goes.

If neither path can run, the API answers `503 similarity_unavailable` and the
page suggests checking analysis and server reachability.

### 3. Exclude, diversify and rerank

The candidate rows are loaded with their metadata and embeddings and then:

1. dropped if the canonical id is already in the playlist;
2. dropped if their canonical id has no mapping on the selected server (so no
   unplayable or internal id can reach the page);
3. dropped if their normalized `title + artist` signature duplicates a playlist
   song or an already-picked suggestion;
4. capped per normalized artist name using AudioMuse-AI's
   `MAX_SONGS_PER_ARTIST` setting (default 3; `0` disables the cap);
5. sorted by unrounded fit descending, with title, artist and item id as
   deterministic tie-breakers;
6. translated back to the selected server's provider track ids and returned in
   rank order with title, artist, album, tempo, energy, key, scale and rounded
   fit.

The plugin never returns an internal `fp_` id to the browser. The ids used by
the page for playback and for the add request are Navidrome's own track ids.

## Adding a song

`POST /api/add` receives the playlist id, the suggestion's Navidrome track id
and the selected server. Under that server's context, the plugin:

1. confirms the playlist still exists and reads its provider track ids;
2. canonicalizes the clicked track and the existing playlist ids;
3. if the canonical track is already in the playlist, answers
   `already_present: true` without calling Navidrome;
4. translates the canonical track to its Navidrome song id; if it is not
   available on the selected server, answers `404 song_not_found`;
5. calls `_add_to_playlist(playlist_id, [navidrome_song_id])` on the stock
   `tasks/mediaserver/navidrome.py` module through `service.navidrome_backend`;
6. re-reads the playlist after a successful append and reports its stored track
   count, so two quick adds answered concurrently report the real total (for
   example 44, not 43) instead of both reporting the old count plus one.
   `track_count_confirmed` is `true` when that post-append read succeeded and
   the count rose above the pre-append count; if the confirmation read fails it
   is `false` and `track_count` falls back to `old count + 1` (the page then
   adds one locally per accepted append, never both). `already_present`
   responses report the current count with `track_count_confirmed: true`.

The stock helper sends Subsonic `updatePlaylist` requests in batches:

```
POST <Navidrome>/rest/updatePlaylist.view
  playlistId=<playlist id>
  songIdToAdd=<Navidrome song id>          (one per song in the batch)
  public=true
```

It authenticates with the configured Navidrome credentials and returns `True`
only when every batch reports Subsonic `status: ok`. It never clears, deletes
or recreates the playlist, so the playlist id, name and existing songs stay in
place and the new song lands at the end. There is intentionally **no fallback
to `create_or_replace_playlist`**: if the helper is missing or returns failure,
adding fails and the playlist is not rewritten.

### Caveats

- **Visibility flag.** The stock Navidrome helper sends `public=true` on every
  `updatePlaylist` request. Depending on Navidrome's handling, appending to a
  private playlist can make it public. If playlists must stay private, verify
  this against your Navidrome version before using **+**.
- **Internal helper.** `_add_to_playlist` is not part of the documented plugin
  API. It is present in stock v3.8.3/v3.8.4; a later core release could rename
  or remove it. In that case the plugin returns `append_unsupported` and never
  replaces the playlist.
- **Not atomic across concurrent clients.** The duplicate check and the append
  are separate calls; another client editing the playlist in between can still
  race. Two clients appending the same song at the same instant can create a
  duplicate on the server. Repeated clicks in this plugin are caught by the
  duplicate check.
- **Not tested against a live Navidrome instance as part of this build.** The
  append path is covered by mocked HTTP/Subsonic tests and by the browser
  harness's in-memory fake server; verify on your Navidrome before relying on
  it for a large cleanup.

Because suggestions are computed from the playlist as it was when loaded,
press **Refresh suggestions** or **Show more** after adding songs to include
them in the next profile. The next suggestion response excludes every song that
is now in the playlist, including the ones just added.

## Demo playback and fallbacks

Demo playback reuses AudioMuse-AI's existing endpoints; the plugin does not
download or process audio itself:

1. On a row click the page calls `POST /api/demo` with that song's provider id
   and the selected server. The response's `start_seconds` / `end_seconds` mark
   the chorus or drop found from the stored neural fingerprint.
2. The page requests only that piece from
   `GET /api/recording_search/play/<id>?start=<start>&seconds=<length>&server=<id>`
   and plays it in one shared `<audio>` element.
3. If the demo API reports that the neural fingerprint is disabled (`503`), a
   song has no fingerprint (`null` times), or the demo lookup otherwise fails,
   the page falls back to an opening preview: `start=0` and a length of
   `min(600, SONG_DEMO_SECONDS)` seconds. The player bar labels this
   *Opening preview*, not *Demo*.
4. If the audio route itself fails or the browser cannot decode the stream, the
   row returns to idle and the page shows a friendly error. A browser autoplay
   policy rejection leaves the player visible paused so the play button starts
   it with a fresh user gesture.

The demo API is the only part that needs neural fingerprints; normal audio
streaming through the piece route works without them. Demo lookups are cached
per song on the page, so replaying a row does not ask `/api/demo` again.

## API routes

All routes are under `/plugins/playlist_suggestions/`:

| Method | Route | Purpose |
|---|---|---|
| GET | `/` | Plugin page |
| GET | `/api/playlists?server=<id>` | Navidrome playlists for the selected server |
| GET | `/api/suggestions?playlist=<id>&limit=<n>&server=<id>` | Suggestions for a playlist |
| POST | `/api/add` | Append one song; JSON `{playlist_id, item_id, server}` |
| GET | `/assets/<file>` | Plugin CSS/JS from the blueprint's static folder |

Error payloads are `{"error": "...", "code": "..."}`. Codes include
`unsupported_server`, `navidrome_required`, `unknown_server`,
`append_unsupported`, `append_failed`, `song_not_found`, `playlist_not_found`,
`invalid_request`, `media_server_error` and `similarity_unavailable`.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Page says it needs a Navidrome server / `navidrome_required` | Add a Navidrome server in **Settings > Servers** and reload. Other server types do not satisfy this plugin. |
| `unsupported_server` | The request named a Jellyfin, Emby, Plex or Lyrion server. Use a Navidrome server id or display name. |
| No playlists in the dropdown | Check that the configured Navidrome user can see playlists on the selected server, then press the refresh icon. The container log has the backend error. |
| "None of the songs in this playlist have been analyzed yet" | Run AudioMuse-AI analysis for the library. At least one playlist song needs an embedding in the `embedding` table. |
| Suggestions stay empty with "Every analyzed candidate is already in this playlist" | Either the playlist already contains every analyzed song on that server, or the audio index/scan returned only playlist tracks. Add more songs to the library/analysis, or press Refresh after the index is rebuilt. |
| "Similarity search is unavailable right now" (HTTP 503) | Both the IVF index query and the embedding scan failed. Check that the library has embeddings, that audio analysis/index building completed, and that the Flask container can reach the database. The container log has the detailed error. |
| Clicking a row says *Opening preview* instead of *Demo* | Neural fingerprint is disabled or this song has none stored. Enable `NEURAL_FINGERPRINT_ENABLED` and run the fingerprint analysis for real chorus/drop demos. |
| Clicking a row shows a playback error | Check that the Flask container can reach Navidrome and download the track, that the browser supports the returned audio (FLAC/WAV), and the container log for `Playback download failed`. |
| `append_unsupported` | The running AudioMuse-AI core does not expose the Navidrome `_add_to_playlist` helper this plugin uses. The playlist is left untouched; check your core version. |
| + fails with `append_failed` / "Navidrome did not accept the song" | Confirm the playlist still exists and that the configured Navidrome user may edit it. A private playlist that becomes public may also be a concern; see the visibility caveat above. |
| A new song does not change the next suggestions | Press **Refresh suggestions** or **Show more**; the suggestions currently displayed are not recomputed until you do. |
| Local install cannot download the plugin | The plugin's `sourceUrl` must be reachable from the AudioMuse-AI container, not just your browser. Rebuild the catalog with `--base-url http://<reachable-ip>:8000` and re-add/refresh the repository. |

Logs: Flask container logs for the page/API/append/demo errors
(`docker logs <flask-container>`); worker logs for analysis and similarity-index
build messages. Plugin log lines start with `Playlist Suggestions:` under the
`audiomuse.plugin` logger.

## Privacy and security

- No external network calls, CDN assets, trackers or extra services. All CSS,
  JavaScript and artwork are shipped in the plugin; all browser requests are
  same-origin to AudioMuse-AI.
- No extra pip dependencies, no new database tables, no plugin settings and no
  background tasks. The plugin is stateless; Navidrome's playlist is the source
  of truth.
- All API routes live under `/plugins/playlist_suggestions/` and inherit
  AudioMuse-AI's login protection; an unauthenticated visitor gets the normal
  login flow. Appends run server-side through Navidrome's playlist-update helper
  with the configured server credentials; no credentials are sent to the
  browser.
- Responses never expose internal `fp_` ids, database details, credentials or
  tracebacks. Unexpected errors return a generic message and are logged in the
  container.
- Every dynamic string from the API is rendered with DOM `textContent` into
  cloned `<template>` markup; the front-end never injects backend text as HTML.

## Files

| Path | Purpose |
|---|---|
| `manifest.json` | Single-plugin catalog for **Plugins > Repositories**. `pluginUrl` points at the raw root `plugin.json`. Generated by the build script. |
| `plugin.json` | Plugin manifest / release entry: id, name, author, description, Flask target, version list, `min_core_version` (`3.8.3`), raw `sourceUrl` and md5 `checksum`. |
| `dist/playlist_suggestions-0.2.0.zip` | Installable runtime package referenced by `plugin.json`. Contains only `__init__.py`, `service.py`, `recommender.py`, the template and CSS/JS; reproducible and checksum-matched. |
| `plugins/playlist_suggestions/__init__.py` | Blueprint, page route, JSON API routes, Navidrome-only page config, player URLs and `register(ctx)`. |
| `plugins/playlist_suggestions/service.py` | Navidrome server filtering, playlist normalisation, profile and ranking pipeline, idempotent append through Navidrome's helper, error mapping. |
| `plugins/playlist_suggestions/recommender.py` | Pure numpy math: unit vectors, profile/seed matrix, mean-cosine fit, exclusions, artist cap and deterministic ranking. |
| `plugins/playlist_suggestions/templates/playlist_suggestions.html` | Accessible page fragment, SVG artwork and inert row/toast templates. |
| `plugins/playlist_suggestions/static/playlist_suggestions.css` | Theme-aware, responsive styling. |
| `plugins/playlist_suggestions/static/playlist_suggestions.js` | Vanilla JS for playlist picker, suggestion queue, shared audio player, add state and toasts. |
| `plugins/playlist_suggestions/dev/` | QA preview harness, mock data/audio, browser-suite docs and screenshots (not part of the shipped zip). |
| `scripts/build_catalog.py` | Builds the deterministic zip in `dist/`, writes raw `sourceUrl`/`checksum` into `plugin.json` and regenerates `manifest.json`. |
| `test/unit/` | Plugin unit tests (recommender, service, routes) plus a lightweight `conftest.py` that locates the companion core checkout. |
| `test/ui/run_ui_tests.js` | Playwright browser suite (Edge/Chromium via `playwright-core`); see the dev README. |
| `LICENSE` | GNU Affero General Public License v3.0, matching AudioMuse-AI. |

## Development and tests

The plugin source lives in this repository; AudioMuse-AI provides the app shell,
plugin API, analysis data and media-server registry. By default the tests and
dev harness look for the core checkout at `../AudioMuse-AI` (a sibling of this
repo). Point them elsewhere with the `AUDIOMUSE_CORE` environment variable
(absolute or relative path):

```powershell
$env:AUDIOMUSE_CORE = 'D:\src\AudioMuse-AI'
```

No modified core files are needed. Stock AudioMuse-AI v3.8.3/v3.8.4 is enough.

### Plugin unit tests

The tests replace the service, registry, provider and page boundaries, so they
need no database or live Navidrome server. With a virtual environment containing
the core runtime packages (`Flask`, `numpy`, `requests`, `psycopg2-binary`,
`PyYAML`, `argon2-cffi`, `PyJWT`, `psutil`, `pytest`):

```powershell
# From this repository's root
python -m pytest -p no:cacheprovider -q test/unit
```

Expected: **204 passed** (116 recommender + 56 service + 32 routes), run against
stock AudioMuse-AI v3.8.3 and v3.8.4. The service tests use a fake
`service.navidrome_backend` helper and also assert that the imported stock
Navidrome module exposes `_add_to_playlist`; the route tests check the stock
three-argument `render_page` call and Navidrome-only server filtering.

The `test/unit/conftest.py` resolves the core root from `AUDIOMUSE_CORE` or the
sibling default, validates that it contains `plugin/api.py` and
`tasks/mediaserver`, and puts it on `sys.path`; it does not import the core
test-suite conftest. If `AUDIOMUSE_CORE` is set to a bad path the suite exits
with an actionable usage error instead of silently using another checkout.

A minimal environment can be created with:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --no-cache-dir --only-binary :all: `
  flask numpy requests psycopg2-binary PyYAML argon2-cffi PyJWT pytest psutil packaging
```

### Preview harness and browser suite

`plugins/playlist_suggestions/dev/` contains a mock-backed preview that runs the
real plugin routes, ranking code, template, CSS and JavaScript against the real
stock core page shell; only the database, Navidrome endpoints, IVF index, demo
lookup and audio stream are faked. `test/ui/run_ui_tests.js` drives it with
headless Edge and checks playback, fallbacks, adds, concurrency, state handling,
server scoping, XSS safety, accessibility, mobile and dark mode.

See [`plugins/playlist_suggestions/dev/README.md`](plugins/playlist_suggestions/dev/README.md)
for the companion core requirement, one-time `.qa-tools` setup, harness and
browser-test commands, scenarios, limitations and screenshots. QA tooling under
`.qa-tools/` is gitignored and not committed; the screenshots and
`ui-test-report.json` are committed under `plugins/playlist_suggestions/dev/artifacts/`.

Final recorded browser run against a clean stock AudioMuse-AI **v3.8.4** core
and the real plugin: **40/40 passed** in 91.6 seconds. The same 40-test suite
was also run against a pristine stock **v3.8.3** checkout with isolated
artifacts (not committed): **40/40 passed** in 77.8 seconds. Both runs used
only stock core files.

### Design notes and limits

- The plugin is deliberately Flask-only: it serves no worker hooks, jobs or
  scheduled tasks. Analysis, fingerprinting and audio streaming remain core
  responsibilities.
- Only Navidrome is supported. The append path uses the stock Navidrome
  backend's internal `_add_to_playlist` helper and has been tested only against
  mocked Navidrome HTTP/Subsonic responses in unit tests and the in-memory fake
  server in the browser harness. It has **not** been exercised against a live
  Navidrome instance as part of this build; verify it on your server before
  relying on it for a large cleanup.
- The helper sends `public=true` on each playlist update; a private playlist may
  become public. Check this on your Navidrome version.
- The plugin does not use `create_or_replace_playlist` as a fallback. If the
  Navidrome helper is unavailable or fails, the playlist is left untouched.
- Playlist reads and appends are separate calls, so a concurrent edit from
  another client between the duplicate check and the append can still race. The
  append itself adds only the new track and never rewrites existing entries.
- Suggestions are computed from the playlist snapshot at request time. The page
  does not live-update from other clients' edits; press Refresh.
- `fit` reflects the analyzed embedding space of the songs (the same
  MusicNN/audio embedding index used by core similarity). It does not inspect
  lyrics, user ratings or play history.
- The browser suite uses Edge/Chromium and emulated mobile viewports; it does
  not cover Firefox or Safari.

## Version

**0.2.0** - Navidrome-only release: playlist picker, playlist-profile
suggestions, click-to-play neural demos with opening-preview fallback,
idempotent append to existing Navidrome playlists, and a single-plugin
raw-GitHub catalog. Works on stock AudioMuse-AI 3.8.3 or newer. Jellyfin, Emby,
Plex and Lyrion are not supported.

## License

GNU Affero General Public License v3.0 - see [LICENSE](LICENSE). The plugin is
built for [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI) and keeps
the project's AGPL-3.0 headers.
