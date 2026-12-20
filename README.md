# Playlist Suggestions

An [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI) plugin that reads a
playlist on your music server, learns the sound of the songs already in it, and
suggests new songs that fit the rest of the playlist. Click a suggested song to
hear its demo, then press **+** on the right to append it to the playlist.

This is the plugin's **own repository** and its own single-plugin AudioMuse-AI
catalog. Add it under **Plugins > Repositories** with one raw GitHub URL:

```text
https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main/manifest.json
```

`manifest.json` lists only **Playlist Suggestions**; it points at the root
`plugin.json`, whose `sourceUrl` and md5 `checksum` point at the release zip in
`dist/` on `raw.githubusercontent.com`.

The playlist is edited in place: adding a song never clears, reorders, deletes
or recreates the playlist.

## Preview

These screenshots come from the browser test harness with mock playlists and
mock audio; the real plugin routes, ranking code, template, CSS and JavaScript
are running. See [`plugins/playlist_suggestions/dev/README.md`](plugins/playlist_suggestions/dev/README.md)
for how to launch the preview and the full set of states.

![Playlist Suggestions with ranked songs, fit scores and metadata chips](plugins/playlist_suggestions/dev/artifacts/desktop-light-02-suggestions.png)

![A demo playing, a song added with the green check, updated track count and success toast in dark mode](plugins/playlist_suggestions/dev/artifacts/desktop-dark-04-added.png)

![Mobile view with a demo playing and the docked mini-player](plugins/playlist_suggestions/dev/artifacts/mobile-03-playing.png)

## What you get

- **Pick a playlist.** The page lists the playlists on the music server selected
  in the AudioMuse-AI sidebar. Your last choice is remembered per server. A
  single-playlist server selects its only playlist automatically.
- **Suggestions blended from the whole playlist.** Every suggestion is scored by
  its average similarity to *all* analyzed songs in the playlist, not to one
  seed song. Existing tracks, structural duplicates and over-represented artists
  are left out. A "Fit %" and small tempo / energy / key chips give you context
  for each pick.
- **Audition with a click.** Clicking the main part of a row plays that song's
  demo - the chorus or drop AudioMuse-AI finds from its neural fingerprint.
  Click the same row again to pause/resume, or click another row to switch.
  A compact player bar shows progress, has play/pause and stop controls, and
  labels whether you are hearing a demo or an opening preview.
- **Add with + on the right.** The separate plus button appends the track to the
  end of the selected playlist. It never starts playback. When the song is
  accepted the button becomes a green check, the track count updates, and a
  polite status message confirms the addition. Clicking + twice, or adding a
  song that is already present, does not create a duplicate.
- **Refresh and Show more.** Recommendations use the songs currently in the
  playlist. After adding a few tracks, press **Refresh suggestions** (or **Show
  more**) to blend the newly added songs into the profile too.
- **Works with every supported music server.** Playlist listing, reading,
  playback and appending go through AudioMuse-AI's media-server abstraction:
  Jellyfin, Emby, Plex, Navidrome and Lyrion.

## Requirements

1. **AudioMuse-AI with the append and page-scope support described below.**
   The catalog entry declares `"min_core_version": "3.8.3"`, and the plugin
   uses two small core extensions that are not in upstream AudioMuse-AI v3.8.3
   or v3.8.4. Ready-to-apply patches for both releases live in
   [`core-patch/`](core-patch/) and are described in [Core support](#core-support).
   Apply the patch matching your core (or deploy a core that already carries
   the same changes) before installing the plugin:
   - `tasks.mediaserver.add_tracks_to_playlist(playlist_id, item_ids)` and its
     five provider adapters (Jellyfin, Emby, Plex, Navidrome, Lyrion), so a song
     can be appended without rewriting the playlist. Without it the plugin
     reports `core_update_required` and never falls back to replacing the
     playlist.
   - `plugin.api.render_page(..., page_scope='server')` plus the
     `templates/includes/layout.html` override, so a plugin page under the
     Plugins menu can use the per-server sidebar picker and scope chip.
   The patch updates `docs/PLUGIN.md` in the core checkout with the documented
   API. Without the patch the page still loads and plays demos, but **+**
   answers `core_update_required` and never rewrites the playlist, and the page
   cannot opt into the per-server scope chip.
2. **Analyzed songs.** AudioMuse-AI must have analyzed at least one song in the
   chosen playlist, and the library should have analyzed embeddings. The plugin
   uses the same audio embeddings and similarity index as *Playlist from Similar
   Song*; see [How suggestions work](#how-suggestions-work). If the audio IVF
   index is not ready, a bounded database scan is used as a fallback.
3. **Optional: neural fingerprint for real demos.** With
   `NEURAL_FINGERPRINT_ENABLED=true` and the fingerprint model/codebook in place,
   clicking a row plays the actual chorus/drop. With the fingerprint off, or
   for a song that has no fingerprint stored, the row still plays a clearly
   labelled opening preview instead of failing.
4. **No extra pip packages.** The plugin lists no `requirements` and targets
   only the Flask container (`"targets": ["flask"]`), so it works on Docker,
   Kubernetes and the standalone builds.
5. **Media-server permissions.** The configured music-server user must be able
   to read playlists, stream tracks and edit the chosen playlist.

## Install

This repository is a public, single-plugin AudioMuse-AI catalog. You do **not**
need to clone it or run a local web server to install the plugin: add the raw
`manifest.json` URL under **Plugins > Repositories** and install from the
Catalog tab.

### 1. Apply the core support patch (once)

The plugin's safe append and per-server scope need the small core additions in
[`core-patch/`](core-patch/): use
`audiomuse-3.8.3-playlist-suggestions-core.patch` on AudioMuse-AI v3.8.3, or
`audiomuse-3.8.4-playlist-suggestions-core.patch` on v3.8.4. Apply the matching
patch, commit/deploy that core, and restart AudioMuse-AI before installing the
plugin. See [Core support](#core-support) for the exact commands and what the
patch changes. If your AudioMuse-AI already carries these changes, skip this
step. Cores older than 3.8.3 are not supported and will not list the plugin.

### 2. Add the repository and install

1. Sign in to AudioMuse-AI as an admin and open **Plugins > Repositories**.
2. Add this catalog URL:

   ```text
   https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main/manifest.json
   ```

3. Open the **Catalog** tab (click **Refresh catalog** if the new repository is
   not listed yet) and click **Install** next to **Playlist Suggestions**.
   Confirm the warning.
4. Click **Apply now (restart)** and wait for AudioMuse-AI to come back.
5. Open **Plugins > Playlist Suggestions** in the sidebar.

The catalog contains only this plugin. The default community catalog is still
listed alongside it. AudioMuse-AI downloads `plugin.json` and the release zip
from `raw.githubusercontent.com`, verifies the md5 checksum recorded in
`plugin.json`, and copies the runtime code into its plugins volume.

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
reach, for example `--base-url http://192.168.1.20:8000`; inside a container
`127.0.0.1` is the container itself.

After local testing, **rebuild with the default raw URL before committing** so
the checked-in `plugin.json` / `manifest.json` point back at GitHub:

```powershell
python scripts/build_catalog.py
```

### Updating the plugin

1. Edit the runtime files under `plugins/playlist_suggestions/`.
2. Bump the version in `plugin.json` and add a new entry to `versions` (with
   the new `version`, `min_core_version` and `changelog`; `sourceUrl` and
   `checksum` are filled in by the build script).
3. Run `python scripts/build_catalog.py` with the default raw base URL. This
   writes `dist/playlist_suggestions-<version>.zip`, updates `plugin.json` and
   regenerates `manifest.json`.
4. Commit the source changes, `plugin.json`, `manifest.json` and the new zip
   under `dist/`, then push to `main`. The raw manifest URL stays the same.
5. In AudioMuse-AI, click **Refresh catalog**, then **Update** / **Reinstall**
   on the Catalog tab and apply the restart.

`dist/` keeps older zips so historical `versions` entries remain downloadable.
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
   list comes from the music server selected in the sidebar. The refresh button
   beside it reloads the list from that server.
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
   after success it becomes a green check marked *Added*. If the music server
   rejects the request, the button becomes clickable again and an inline error
   explains what to check.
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

The plugin reads the playlist's track ids from the selected server and resolves
them to AudioMuse-AI's canonical catalogue ids through the server registry. It
then loads each track's analysis embedding (`get_tracks_by_ids`) and builds a
profile from the usable embeddings:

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
server, so the index's availability mask only returns tracks present on that
server. The plugin queries the index with the playlist centroid for a candidate
pool (at most 500 tracks, scaled with the requested limit and playlist size).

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
the page for playback and for the add request are the selected server's own
ids.

### 4. Adding a song

`POST /api/add` receives the playlist id, the suggestion's provider track id and
the selected server. Under that server's context, the plugin:

1. confirms the playlist still exists and reads its provider track ids;
2. canonicalizes the clicked track and the existing playlist ids;
3. if the canonical track is already in the playlist, answers
   `already_present: true` without calling the music server's append endpoint;
4. checks the track maps to the selected server;
5. calls `tasks.mediaserver.add_tracks_to_playlist(playlist_id, [canonical_id])`
   through the active server context;
6. re-reads the playlist after a successful append and reports its stored track
   count, so two quick adds answered concurrently report the real total (for
   example 44, not 43) instead of both reporting the old count plus one.
   `track_count_confirmed` is `true` when that post-append read succeeded and
   the count rose above the pre-append count; if the confirmation read fails it
   is `false` and `track_count` falls back to `old count + 1` (the page then
   adds one locally per accepted append, never both). `already_present`
   responses report the current count with `track_count_confirmed: true`.

The core append API translates the canonical id to the provider id and calls the
provider's non-destructive append:

| Server | Append call |
|---|---|
| Jellyfin | `POST /Playlists/{id}/Items` with `ids` and `userId` |
| Emby | `POST /emby/Playlists/{id}/Items` with `Ids` and `UserId` |
| Plex | `PUT /playlists/{id}/items` with the server metadata URI (machine id + rating keys) |
| Navidrome | Subsonic `updatePlaylist` with `add songIdToAdd` batches |
| Lyrion | `playlists edit cmd:add playlist_id:<id> url:<url>` resolved from `titles`, verified by comparing stored track counts before and after |

No provider path clears or deletes the playlist. There is intentionally **no
fallback to `create_or_replace_playlist`**: if the core lacks
`add_tracks_to_playlist`, adding fails with a clear `core_update_required`
message rather than risk rewriting your playlist. If the server accepts the
call but reports failure, the page shows the error and lets you retry.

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

## Multi-server behaviour

The Playlist Suggestions page is **per server**. The sidebar picker supplies the
selected server; changing it reloads the page. The front-end reads the
sidebar's saved choice on load and sends that server id on every playlist,
suggestion, add, demo and audio request. The page shows a "Per server" chip
when more than one server is configured, and the server name beside the picker.

DEFAULT server: the plugin binds the registry row for the default server as
well, and maps of provider ids are resolved against it. Secondary servers use
the canonical `track_server_map` to resolve playlist tracks, candidate
availability and back-translation. The backend rejects an unknown server with
HTTP 400 instead of silently falling back to another server.

## Troubleshooting

| Symptom | What to check |
|---|---|
| No playlists in the dropdown | Check that the configured media-server user can see playlists on the selected server, then press the refresh icon. Some server APIs report failures as an empty list; the container log has the provider error. |
| "None of the songs in this playlist have been analyzed yet" | Run AudioMuse-AI analysis for the library. At least one playlist song needs an embedding in the `embedding` table. |
| Suggestions stay empty with "Every analyzed candidate is already in this playlist" | Either the playlist already contains every analyzed song on that server, or the audio index/scan returned only playlist tracks. Add more songs to the library/analysis, or press Refresh after the index is rebuilt. |
| "Similarity search is unavailable right now" (HTTP 503) | Both the IVF index query and the embedding scan failed. Check that the library has embeddings, that audio analysis/index building completed, and that the Flask container can reach the database. The container log has the detailed error. |
| Clicking a row says *Opening preview* instead of *Demo* | Neural fingerprint is disabled or this song has none stored. Enable `NEURAL_FINGERPRINT_ENABLED` and run the fingerprint analysis for real chorus/drop demos. |
| Clicking a row shows a playback error | Check that the Flask container can reach the media server and download the track, that the browser supports the returned audio (FLAC/WAV), and the container log for `Playback download failed`. |
| + shows "could not append safely" / `core_update_required` | The running AudioMuse-AI core predates `add_tracks_to_playlist`. Deploy this repository's core changes and restart. The plugin will not rewrite the playlist as a workaround. |
| + fails with a permission or "did not accept" error | Confirm the playlist still exists and that the configured server user may edit it. For Plex, the user needs write access to the playlist; for Jellyfin/Emby the playlist endpoint requires the configured token/user; for Navidrome the user must own or be allowed to edit it; for Lyrion the server-side playlist edit command must be permitted. |
| A new song does not change the next suggestions | Press **Refresh suggestions** or **Show more**; the suggestions currently displayed are not recomputed until you do. |
| Local install cannot download the plugin | The plugin's `sourceUrl` must be reachable from the AudioMuse-AI container, not just your browser. Rebuild the catalog with `--base-url http://<reachable-ip>:8000` and re-add/refresh the repository. |

Logs: Flask container logs for the page/API/append/demo errors
(`docker logs <flask-container>`); worker logs for analysis and similarity-index
build messages. Plugin log lines start with `Playlist Suggestions:` under the
`audiomuse.plugin` logger.

## Privacy and security

- No external network calls, CDN assets, trackers or extra services. All CSS,
  JavaScript and artwork are shipped in the plugin; all requests are
  same-origin to AudioMuse-AI.
- No extra pip dependencies, no new database tables, no plugin settings and no
  background tasks. The plugin is stateless; the media server's playlist is the
  source of truth.
- All API routes live under `/plugins/playlist_suggestions/` and inherit
  AudioMuse-AI's login protection; an unauthenticated visitor gets the normal
  login flow. Writes go through the core media-server API using the configured
  server credentials; no credentials are sent to the browser.
- Responses never expose internal `fp_` ids, database details, credentials or
  tracebacks. Unexpected errors return a generic message and are logged in the
  container.
- Every dynamic string from the API is rendered with DOM `textContent` into
  cloned `<template>` markup; the front-end never injects backend text as HTML.

## Core support

Upstream AudioMuse-AI v3.8.3 and v3.8.4 do not expose a safe way to append to an
existing playlist, and their plugin page wrapper cannot declare per-server
scope. This repository carries the core diff needed by the plugin as two
ready-to-apply patches, one per supported core release:

| Core release | Patch | Tested commit |
|---|---|---|
| v3.8.3 | [`core-patch/audiomuse-3.8.3-playlist-suggestions-core.patch`](core-patch/audiomuse-3.8.3-playlist-suggestions-core.patch) | `v3.8.3` tag (`00efedb8`) |
| v3.8.4 | [`core-patch/audiomuse-3.8.4-playlist-suggestions-core.patch`](core-patch/audiomuse-3.8.4-playlist-suggestions-core.patch) | `f8aad9bd` |

The plugin catalog entry declares `"min_core_version": "3.8.3"`, so a stock
v3.8.3 or newer core lists the plugin. **The core patch is still required for
the + button and the per-server scope chip.** Applying the patch does not
change the core's `APP_VERSION`; it adds the missing APIs to that release.

The two patches contain the same runtime, docs and test changes. The only
difference is the `templates/includes/layout.html` hunk: v3.8.4 added a
`vocal_filter.js` include that v3.8.3 does not have, so the v3.8.3 page-scope
hunk only switches the scope variable and container attribute; its page-scope
test file accordingly omits the vocal-filter assertions.

### What the patch adds

- `tasks.mediaserver.add_tracks_to_playlist(playlist_id, item_ids, user_creds=None)`
  and provider adapters for Jellyfin, Emby, Plex, Navidrome and Lyrion. Each
  adapter appends to the **end** of the playlist without clearing, deleting or
  recreating it and keeps the playlist id stable. Lyrion uses the server-side
  `playlists edit cmd:add` path with a before/after stored-count check instead
  of its connected-player load/delete/save flow.
- `plugin.api.render_page(body, title=None, active='plugins', page_scope=None)`
  plus a `templates/includes/layout.html` override, so a plugin page under the
  Plugins menu can opt into the per-server sidebar picker and "Per server" chip.
- Updated documented API in core `docs/PLUGIN.md`.
- Core tests: `test/unit/test_mediaserver_append_playlist.py` (56 tests) and
  `test/unit/test_plugin_page_scope.py` (25 tests).

The plugin itself never patches core code at runtime and never falls back to
`create_or_replace_playlist`; if the append API is missing, **+** answers
`core_update_required` and the playlist is left untouched.

### Apply the patch

From a clean AudioMuse-AI checkout of the matching release (no other local
changes touching these files), apply the patch for your version:

```powershell
# AudioMuse-AI v3.8.3
cd C:/src/AudioMuse-AI
git apply --check ../audiomuse-playlist-suggestions-plugin/core-patch/audiomuse-3.8.3-playlist-suggestions-core.patch
git apply ../audiomuse-playlist-suggestions-plugin/core-patch/audiomuse-3.8.3-playlist-suggestions-core.patch
```

```powershell
# AudioMuse-AI v3.8.4
cd C:/src/AudioMuse-AI
git apply --check ../audiomuse-playlist-suggestions-plugin/core-patch/audiomuse-3.8.4-playlist-suggestions-core.patch
git apply ../audiomuse-playlist-suggestions-plugin/core-patch/audiomuse-3.8.4-playlist-suggestions-core.patch
```

If your checkout already has other upstream changes in those files, use
`git apply --3way` or merge the changes manually. Commit/deploy that core and
restart AudioMuse-AI's Flask container before installing the plugin.

### Verification of the patches

| Check | v3.8.3 + 3.8.3 patch | v3.8.4 + 3.8.4 patch |
|---|---|---|
| Patch applies cleanly to a pristine checkout | yes | yes |
| Core media-server + append + page-scope tests | 367 passed | 367 passed |
| Plugin unit tests (`test/unit`, 178 tests) | 178 passed | 178 passed |
| Browser suite against real plugin + real core shell | 40/40 passed | 40/40 passed |

The committed browser report and screenshots under
`plugins/playlist_suggestions/dev/artifacts/` are from the v3.8.4 certification
run. The v3.8.3 browser run used the same 40-test suite against a pristine
v3.8.3 checkout with the v3.8.3 patch and passed 40/40 in about 84 seconds; its
temporary report is not committed.

The patches have not been submitted upstream; until they are merged, install
one alongside this plugin. The companion AudioMuse-AI v3.8.4 checkout used to
build and certify this plugin carries the same runtime changes.

## Files

| Path | Purpose |
|---|---|
| `manifest.json` | Single-plugin custom catalog for **Plugins > Repositories**. Lists only Playlist Suggestions; `pluginUrl` points at the raw root `plugin.json`. Generated by the build script. |
| `plugin.json` | Plugin manifest / release entry at the raw root URL: id, name, author, description, Flask target, version list, `min_core_version` (`3.8.3`), raw `sourceUrl` and md5 `checksum`. |
| `dist/playlist_suggestions-0.1.0.zip` | Installable runtime package referenced by `plugin.json`. Contains only `__init__.py`, `service.py`, `recommender.py`, the template and the CSS/JS; reproducible and checksum-matched. |
| `plugins/playlist_suggestions/__init__.py` | Blueprint, page route, JSON API routes, page config, player URLs and `register(ctx)`. |
| `plugins/playlist_suggestions/service.py` | Playlist normalisation, profile + candidate ranking pipeline, append checks, server scoping and error mapping. |
| `plugins/playlist_suggestions/recommender.py` | Pure numpy math: unit vectors, profile/seed matrix, mean-cosine fit, exclusions, artist cap and deterministic ranking. |
| `plugins/playlist_suggestions/templates/playlist_suggestions.html` | Accessible page fragment, SVG artwork and inert row/toast templates. |
| `plugins/playlist_suggestions/static/playlist_suggestions.css` | Theme-aware, responsive styling. |
| `plugins/playlist_suggestions/static/playlist_suggestions.js` | Vanilla JS for playlist picker, suggestion queue, shared audio player, add state and toasts. |
| `plugins/playlist_suggestions/dev/` | QA preview harness, mock data/audio, browser-suite docs and screenshots (not part of the shipped zip). |
| `scripts/build_catalog.py` | Builds the deterministic zip in `dist/`, writes raw `sourceUrl`/`checksum` into `plugin.json` and regenerates `manifest.json`. |
| `core-patch/audiomuse-3.8.3-playlist-suggestions-core.patch` | Core diff required on AudioMuse-AI v3.8.3 (append API, `page_scope`, docs, core tests). |
| `core-patch/audiomuse-3.8.4-playlist-suggestions-core.patch` | Core diff required on AudioMuse-AI v3.8.4 (same runtime changes plus the v3.8.4 vocal-filter scope line). |
| `test/unit/` | 178 plugin unit tests (recommender, service, routes) plus a lightweight `conftest.py` that locates the companion core checkout. |
| `test/ui/run_ui_tests.js` | 40-test Playwright browser suite (Edge/Chromium via `playwright-core`); see the dev README. |
| `LICENSE` | GNU Affero General Public License v3.0, matching AudioMuse-AI. |

## Development and tests

The plugin source lives in this repository; the core audio analysis, app shell,
plugin API and media-server abstraction live in a companion AudioMuse-AI
checkout carrying the [core patch](#core-support). By default the tests and dev
harness look for that checkout at `../AudioMuse-AI` (a sibling of this repo).
Point them elsewhere with the `AUDIOMUSE_CORE` environment variable (absolute or
relative path):

```powershell
$env:AUDIOMUSE_CORE = 'D:\src\AudioMuse-AI'
```

### Plugin unit tests

The tests replace the service, registry, provider and page boundaries, so they
need no database or live media server. With a virtual environment containing
the core runtime packages (`Flask`, `numpy`, `requests`, `psycopg2-binary`,
`PyYAML`, `argon2-cffi`, `PyJWT`, `psutil`, `pytest`):

```powershell
# From this repository's root
python -m pytest -p no:cacheprovider -q test/unit
```

Expected: **178 passed** (116 recommender + 38 service + 24 routes). The new
`test/unit/conftest.py` resolves the core root from `AUDIOMUSE_CORE` or the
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

### Core support tests

The core tests added by the patch live in the companion core checkout:

```powershell
cd ../AudioMuse-AI
python -m pytest -p no:cacheprovider -q `
  test/unit/test_mediaserver.py test/unit/test_mediaserver_plex.py `
  test/unit/test_mediaserver_append_playlist.py test/unit/test_plugin_page_scope.py
```

Expected: **367 passed** (the existing Jellyfin, Emby, Plex, Navidrome and
Lyrion media-server suites plus 56 append tests and 25 page-scope tests). These
were verified on pristine v3.8.3 and v3.8.4 checkouts after applying the
matching core patch.

### Preview harness and browser suite

`plugins/playlist_suggestions/dev/` contains a mock-backed preview that runs the
real plugin routes, ranking code, template, CSS and JavaScript against the real
core page shell; only the database, media server, IVF index, demo lookup and
audio stream are faked. `test/ui/run_ui_tests.js` drives it with headless Edge
and checks playback, fallbacks, adds, concurrency, state handling, server
scoping, XSS safety, accessibility, mobile and dark mode.

See [`plugins/playlist_suggestions/dev/README.md`](plugins/playlist_suggestions/dev/README.md)
for the companion core requirement, one-time `.qa-tools` setup, harness and
browser-test commands, scenarios, limitations and screenshots. QA tooling under
`.qa-tools/` is gitignored and not committed; the 36 screenshots and
`ui-test-report.json` are committed under `plugins/playlist_suggestions/dev/artifacts/`.

Final recorded browser run: **40/40 passed** in 77.2 seconds against the real
plugin and real core layout, using the final on-disk production files and the
core checkout after its old plugin folder was removed.

### Design notes and limits

- The plugin is deliberately Flask-only: it serves no worker hooks, jobs or
  scheduled tasks. Analysis, fingerprinting and audio streaming remain core
  responsibilities.
- Append adapters are covered by mocked HTTP/JSON-RPC unit tests for all five
  servers, and the browser harness drives the real plugin/service/append code
  against an in-memory fake media server. They have **not** been exercised
  against live Jellyfin, Emby, Plex, Navidrome or Lyrion instances as part of
  this build; verify on your server before relying on them for a large cleanup.
  The core's existing playlist creation paths remain covered by the existing
  media-server regression tests.
- The core patches were tested on pristine v3.8.3 and v3.8.4 trees (367 core
  tests each, 178 plugin unit tests and 40/40 browser tests on both). They have
  not been submitted upstream; later upstream changes to the same files may
  require `git apply --3way` or manual merging. `min_core_version` is `3.8.3`;
  v3.8.3 and v3.8.4 both need their matching patch.
- Playlist reads and appends are separate calls, so a concurrent edit from
  another client between the duplicate check and the append can still race.
  The append itself is an atomic provider call adding only the new track; it
  never rewrites the existing entries. Repeated clicks after the first success
  are caught by the duplicate check on the next click. Two different clients
  appending the same song at the exact same moment can still create a duplicate
  on the server.
- Suggestions are computed from the playlist snapshot at request time. The
  page does not live-update from other clients' edits; press Refresh.
- `fit` reflects the analyzed embedding space of the songs (the same
  MusicNN/audio embedding index used by core similarity). It does not inspect
  lyrics, user ratings or play history.
- The browser suite and mobile checks use Edge/Chromium and emulated mobile
  viewports; they do not cover Firefox or Safari.

## Version

**0.1.0** - first release: playlist picker, playlist-profile suggestions,
click-to-play neural demos with opening-preview fallback, idempotent append via
the core `add_tracks_to_playlist` API, multi-server support and a single-plugin
raw-GitHub catalog. Requires AudioMuse-AI 3.8.3 or newer with the matching core
support patch.

## License

GNU Affero General Public License v3.0 - see [LICENSE](LICENSE). The plugin is
built for [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI) and keeps
the project's AGPL-3.0 headers.
