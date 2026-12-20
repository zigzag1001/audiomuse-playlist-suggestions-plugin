# Playlist Suggestions

An [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI) plugin that picks
songs to fit the rest of a playlist. Choose a playlist, click a suggested song
to hear its demo, then press **+** to add it. The playlist is edited in place:
adding songs never clears, reorders or recreates it.

![A demo playing, a song added with the green check, updated track count and success toast](plugins/playlist_suggestions/dev/artifacts/desktop-dark-04-added.png)

## What it does

- **Pick a playlist** from the selected music server. Your last choice is remembered.
- **Get fitting suggestions** scored by average similarity to all analyzed songs
  already in the playlist, with a fit percentage and tempo, energy and key hints.
- **Hear the demo** by clicking a song: the chorus or drop from AudioMuse-AI's
  neural fingerprint, or a clearly labelled opening preview when no fingerprint
  is available. Pause, resume, switch songs or stop from the row or mini-player.
- **Add with +** on the right. The song is appended to the playlist without
  starting playback or rewriting existing entries; repeated clicks do not add
  duplicates.
- **Refresh suggestions** after adding songs so the new songs shape the next blend.
- Works with Jellyfin, Emby, Plex, Navidrome and Lyrion, multiple music servers,
  light and dark themes, and mobile screens.

## Requirements

- **AudioMuse-AI 3.8.3 or newer with the matching core support patch.** Upstream
  3.8.3 and 3.8.4 do not include the safe append API or per-server plugin scope
  the plugin uses. Patches for both versions are in [`core-patch/`](core-patch/);
  the patch is required for the **+** button. Cores older than 3.8.3 will not
  list the plugin.
- At least one analyzed song in the chosen playlist. Neural fingerprint data is
  optional and only needed for real chorus/drop demos.
- No extra pip packages.

## Installation

1. **Apply the core support patch** for your AudioMuse-AI version (3.8.3 or
   3.8.4) and restart AudioMuse-AI. Commands and details are in
   [Core support](TECHNICAL.md#core-support).
2. Sign in to AudioMuse-AI as an admin and open **Plugins > Repositories**.
   Add this catalog URL:

   ```text
   https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main/manifest.json
   ```

3. Open the **Catalog** tab, click **Refresh catalog** if needed, click
   **Install** next to **Playlist Suggestions**, confirm the warning, then click
   **Apply now (restart)**.
4. Open **Plugins > Playlist Suggestions** in the sidebar.

If the plugin does not appear, make sure the running core is 3.8.3 or newer and
click **Refresh catalog** again. More help is in the
[troubleshooting section](TECHNICAL.md#troubleshooting).

## Documentation

- [Technical Reference](TECHNICAL.md): recommendation algorithm, demo playback
  and fallbacks, core patches, multi-server behaviour, troubleshooting, files
  and development.
- [Dev harness and browser tests](plugins/playlist_suggestions/dev/README.md):
  run the mock-backed preview and the 40-test Playwright suite locally.
- [License](LICENSE): GNU AGPL v3.0.
