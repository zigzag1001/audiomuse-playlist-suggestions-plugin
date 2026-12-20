# Playlist Suggestions

Pick a playlist and get songs that fit the rest of it. Each suggestion shows how
closely it matches the playlist's analysed songs; hear its demo and append to
playlist.

Playlist Suggestions is a plugin for [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI).
Choose a playlist, click a suggested song to hear its demo, then press **+** to
add it. The playlist is edited in place: adding songs never clears, reorders or
recreates it.

![A demo playing, a song added with the green check, updated track count and success toast](plugins/playlist_suggestions/dev/artifacts/desktop-dark-04-added.png)

> **Server support and testing status**
>
> - Works with **Navidrome, Jellyfin, Emby and Plex**. **Lyrion is not supported.**
> - **Navidrome is the tested server. Jellyfin, Emby and Plex are new and
>   untested against live servers**; only automated mocks and browser fakes
>   cover them. Verify them on your server before relying on adds.
> - Works on stock AudioMuse-AI 3.8.3 or newer; no modified core needed.

## What it does

- **Pick a playlist** from the selected server. Your last choice is remembered.
- **Get fitting suggestions** scored by average similarity to all analyzed songs
  already in the playlist, with a fit percentage and tempo, energy and key hints.
- **Hear the demo** by clicking a song: the chorus or drop from AudioMuse-AI's
  neural fingerprint, or a clearly labelled opening preview when no fingerprint
  is available. Pause, resume, switch songs or stop from the row or mini-player.
- **Add with +** on the right. The song is appended to the playlist through the
  server's own playlist-update helper, without starting playback or rewriting
  existing entries; repeated clicks do not add duplicates.
- **Refresh suggestions** after adding songs so the new songs shape the next blend.
- Works with stock AudioMuse-AI, light and dark themes, and mobile screens.

## Requirements

- **AudioMuse-AI 3.8.3 or newer** (stock, no modified core needed).
- A supported server in AudioMuse-AI: **Navidrome, Jellyfin, Emby or Plex**.
  Lyrion is not supported. Jellyfin, Emby and Plex are untested against live
  servers; Navidrome is the tested path.
- At least one analyzed song in the chosen playlist. Neural fingerprint data is
  optional and only needed for real chorus/drop demos.
- No extra pip packages.

## Installation

1. Sign in to AudioMuse-AI as an admin and open **Plugins > Repositories**.
   Add this catalog URL:

   ```text
   https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main/manifest.json
   ```

2. Open the **Catalog** tab, click **Refresh catalog** if needed, click
   **Install** next to **Playlist Suggestions**, confirm the warning, then click
   **Apply now (restart)**.
3. Open **Plugins > Playlist Suggestions** in the sidebar.

If the plugin does not appear, check that the running AudioMuse-AI is 3.8.3 or
newer and click **Refresh catalog** again. More help is in the
[troubleshooting section](TECHNICAL.md#troubleshooting).

## Documentation

- [Technical Reference](TECHNICAL.md): recommendation algorithm, demo playback
  and fallbacks, per-server append behaviour and testing status, limitations,
  troubleshooting, files and development.
- [Dev harness and browser tests](plugins/playlist_suggestions/dev/README.md):
  run the mock-backed preview and the browser test suite locally.
- [License](LICENSE): GNU AGPL v3.0.
