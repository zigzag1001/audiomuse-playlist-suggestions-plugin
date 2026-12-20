# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Playlist Suggestions service layer for Navidrome: playlists, ranking, safe append.

Main Features:
* Only accepts Navidrome servers. Other media-server types (Jellyfin, Emby,
  Plex, Lyrion) are rejected with a clear ``unsupported_server`` error.
* Lists the Navidrome playlists of the selected server and normalises the
  provider-specific shapes into ``id``, ``name`` and an optional ``track_count``.
* Builds a playlist profile from the analysed songs already in the playlist and
  ranks new songs by their average cosine similarity to every usable seed song.
* Retrieves candidate pools from the core audio IVF index (scoped to the selected
  server) and falls back to a bounded, keyset-paged embedding scan when the index
  is unavailable or does not yield enough candidates.
* Adds one song to the end of the chosen playlist through Navidrome's existing
  ``updatePlaylist`` helper, checking for duplicates first so repeated clicks
  never add the same song twice. It never clears, deletes or recreates the
  playlist.
* Never writes to the database and never returns internal ``fp_`` ids: every
  recommendation and playlist id in a response is the selected server's own id.
"""

import heapq
import math

import numpy as np

from plugin import api as plugin_api
from tasks import mediaserver
from tasks.mediaserver import registry

from . import recommender

try:
    from tasks.mediaserver import navidrome as navidrome_backend
except Exception:  # pragma: no cover - only on a core without the Navidrome backend
    navidrome_backend = None

logger = plugin_api.logger

DEFAULT_LIMIT = 12
MAX_LIMIT = 50
MAX_ID_LENGTH = 512

_PLAYLIST_EMPTY = 'empty_playlist'
_PLAYLIST_NO_ANALYSIS = 'no_analysis'
_PLAYLIST_NO_CANDIDATES = 'no_candidates'
_PLAYLIST_OK = 'ok'

_EMBEDDING_SCAN_PAGE = 2000
_EMBEDDING_SCAN_MAX_CANDIDATES = 1000
_INDEX_POOL_MAX = 500

SUPPORTED_SERVER_TYPE = 'navidrome'
_NAVIDROME_REQUIRED_MESSAGE = (
    'Playlist Suggestions requires a Navidrome music server. Add a Navidrome server '
    'in Settings > Servers, then reload this page.'
)
_UNSUPPORTED_SERVER_MESSAGE = (
    'Playlist Suggestions only supports Navidrome servers. Choose a Navidrome server '
    'or add one in Settings > Servers.'
)


class ServiceError(Exception):
    def __init__(self, message, status=500, code='suggestion_error'):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


def _clean_id(value, label, code='invalid_request'):
    if not isinstance(value, str):
        raise ServiceError(f'{label} is required.', 400, code)
    cleaned = value.strip()
    if not cleaned or len(cleaned) > MAX_ID_LENGTH:
        raise ServiceError(f'{label} is not valid.', 400, code)
    return cleaned


def normalize_limit(raw):
    if raw is None or raw == '':
        return DEFAULT_LIMIT
    if isinstance(raw, bool):
        raise ServiceError(
            f'limit must be a whole number from 1 to {MAX_LIMIT}.', 400, 'invalid_request'
        )
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise ServiceError(
            f'limit must be a whole number from 1 to {MAX_LIMIT}.', 400, 'invalid_request'
        ) from exc
    if value < 1 or value > MAX_LIMIT:
        raise ServiceError(
            f'limit must be a whole number from 1 to {MAX_LIMIT}.', 400, 'invalid_request'
        )
    return value


def _coerce_count(raw):
    for key in (
        'ChildCount',
        'childCount',
        'songCount',
        'SongCount',
        'trackCount',
        'TrackCount',
        'itemCount',
        'ItemCount',
        'leafCount',
        'LeafCount',
    ):
        if key not in raw or raw[key] is None or isinstance(raw[key], bool):
            continue
        value = raw[key]
        try:
            count = int(value)
        except (TypeError, ValueError):
            continue
        if count >= 0 and (not isinstance(value, float) or value.is_integer()):
            return count
    return None


def _normalize_playlist(raw):
    if not isinstance(raw, dict):
        return None
    raw_id = raw.get('Id')
    if raw_id is None:
        raw_id = raw.get('id')
    if raw_id is None:
        return None
    playlist_id = str(raw_id).strip()
    if not playlist_id:
        return None
    raw_name = raw.get('Name')
    if raw_name is None:
        raw_name = raw.get('name')
    if raw_name is None:
        raw_name = raw.get('title')
    name = str(raw_name).strip() if raw_name is not None else ''
    return {
        'id': playlist_id,
        'name': name or 'Untitled playlist',
        'track_count': _coerce_count(raw),
    }


def _normalize_playlists(raw_playlists):
    items = []
    seen = set()
    for raw in raw_playlists or []:
        item = _normalize_playlist(raw)
        if item is None or item['id'] in seen:
            continue
        seen.add(item['id'])
        items.append(item)
    items.sort(key=lambda item: (item['name'].casefold(), item['id']))
    return items


def _all_server_rows():
    rows = plugin_api.list_servers() or []
    return [row for row in rows if isinstance(row, dict) and row.get('server_id')]


def _is_navidrome(row):
    return str(row.get('server_type') or '').strip().casefold() == SUPPORTED_SERVER_TYPE


def _server_rows():
    return [row for row in _all_server_rows() if _is_navidrome(row)]


def _selected_server(server_id):
    rows = _server_rows()
    if server_id:
        wanted = str(server_id)
        for row in _all_server_rows():
            if (
                str(row.get('server_id')) == wanted
                or str(row.get('name') or '').casefold() == wanted.casefold()
            ):
                if not _is_navidrome(row):
                    raise ServiceError(_UNSUPPORTED_SERVER_MESSAGE, 400, 'unsupported_server')
                return row
        raise ServiceError('The selected music server no longer exists.', 400, 'unknown_server')
    for row in rows:
        if row.get('is_default'):
            return row
    if rows:
        return rows[0]
    raise ServiceError(_NAVIDROME_REQUIRED_MESSAGE, 400, 'navidrome_required')


def _public_server(server):
    if not server:
        return None
    return {
        'id': server.get('server_id'),
        'name': server.get('name') or 'Music server',
        'type': server.get('server_type'),
        'is_default': bool(server.get('is_default')),
    }


def _server_scope(server):
    return plugin_api.use_server(server.get('server_id') if server else None)


def server_options():
    return [_public_server(row) for row in _server_rows()]


def public_server(server_id):
    return _public_server(_selected_server(server_id))


def list_playlists(server_id=None):
    server = _selected_server(server_id)
    with _server_scope(server):
        try:
            raw_playlists = mediaserver.get_all_playlists()
        except Exception as exc:
            logger.exception('Playlist Suggestions: listing playlists failed')
            raise ServiceError(
                'Could not load playlists from the music server. Check that it is reachable, then try again.',
                502,
                'media_server_error',
            ) from exc
    return {'playlists': _normalize_playlists(raw_playlists), 'server': _public_server(server)}


def _raw_playlists_for(playlist_id):
    try:
        raw = mediaserver.get_all_playlists()
    except Exception as exc:
        logger.exception('Playlist Suggestions: reading playlists failed for %s', playlist_id)
        raise ServiceError(
            'Could not load playlists from the music server. Check that it is reachable, then try again.',
            502,
            'media_server_error',
        ) from exc
    playlists = _normalize_playlists(raw)
    playlist = next((item for item in playlists if item['id'] == playlist_id), None)
    if playlist is None:
        raise ServiceError(
            'That playlist was not found on this music server. Refresh the playlist list and try again.',
            404,
            'playlist_not_found',
        )
    return playlist


def _playlist_track_ids(playlist_id):
    try:
        track_ids = mediaserver.get_playlist_track_ids(playlist_id)
    except Exception as exc:
        logger.exception('Playlist Suggestions: reading tracks failed for playlist %s', playlist_id)
        raise ServiceError(
            'Could not read the songs in that playlist. Check that the music server is reachable, then try again.',
            502,
            'media_server_error',
        ) from exc
    return [
        str(track_id) for track_id in (track_ids or []) if track_id is not None and str(track_id)
    ]


def _canonical_map(provider_ids, target_server_id):
    if not provider_ids:
        return {}
    return registry.canonical_input_ids(list(provider_ids), target_server_id)


def _tracks_by_ids(item_ids):
    if not item_ids:
        return []
    try:
        rows = plugin_api.get_tracks_by_ids(list(item_ids))
    except Exception as exc:
        logger.exception('Playlist Suggestions: loading analysed tracks failed')
        raise ServiceError(
            'Could not read the analysed songs needed for these suggestions. Check the container logs, then try again.',
            500,
            'analysis_read_failed',
        ) from exc
    return [row for row in (rows or []) if isinstance(row, dict) and row.get('item_id') is not None]


def _candidate_pool(limit, excluded_count):
    return min(_INDEX_POOL_MAX, max(limit * 6, 80) + min(excluded_count, 180))


def _index_neighbor_ids(centroid, pool):
    try:
        from tasks import ivf_manager
    except Exception:
        logger.exception(
            'Playlist Suggestions: audio similarity index module could not be imported'
        )
        return []
    try:
        neighbors = ivf_manager.find_nearest_neighbors_by_vector(
            centroid, n=pool, eliminate_duplicates=True
        )
    except Exception:
        logger.exception(
            'Playlist Suggestions: audio similarity index query failed; trying the embedding scan fallback'
        )
        return []
    ids = []
    for neighbor in neighbors or []:
        if not isinstance(neighbor, dict):
            continue
        item_id = neighbor.get('item_id')
        if item_id is not None and str(item_id):
            ids.append(str(item_id))
    return ids


def _rows_by_ids(ids):
    if not ids:
        return []
    try:
        return _tracks_by_ids(list(dict.fromkeys(ids)))
    except ServiceError:
        logger.exception(
            'Playlist Suggestions: candidate tracks could not be loaded from the index result'
        )
        return []


def _eligible_rows(rows, target_server_id):
    rows = [row for row in rows if row.get('item_id') is not None]
    if not rows:
        return [], {}
    canonical_ids = [str(row['item_id']) for row in rows]
    try:
        provider_map = registry.translate_ids(canonical_ids, target_server_id)
    except Exception:
        logger.exception('Playlist Suggestions: translating candidate ids failed')
        return [], {}
    eligible = []
    id_map = {}
    for row in rows:
        canonical_id = str(row['item_id'])
        provider_id = provider_map.get(canonical_id)
        if provider_id is None:
            continue
        copy = dict(row)
        copy['item_id'] = canonical_id
        eligible.append(copy)
        id_map[canonical_id] = str(provider_id)
    return eligible, id_map


def _max_per_artist():
    try:
        value = int(getattr(plugin_api.config, 'MAX_SONGS_PER_ARTIST', 3))
    except (TypeError, ValueError):
        value = 3
    return value if value > 0 else None


def _rank_rows(rows, profile, excluded_ids, excluded_signatures, limit, target_server_id):
    eligible, provider_map = _eligible_rows(rows, target_server_id)
    if not eligible:
        return [], {}
    ranked = recommender.rank_candidates(
        eligible,
        profile,
        limit,
        excluded_ids=excluded_ids,
        excluded_signatures=excluded_signatures,
        max_per_artist=_max_per_artist(),
    )
    return ranked, provider_map


def _scan_embedding_candidates(
    profile, target_server_id, include_legacy_default, excluded_ids, excluded_signatures, limit
):
    dimension = profile.get('dimension')
    if not dimension:
        return []
    db = plugin_api.get_db()
    cur = db.cursor()
    heap = []
    cap = min(_EMBEDDING_SCAN_MAX_CANDIDATES, max(limit * 20, 200))
    last_id = ''
    try:
        while True:
            conditions = ['e.embedding IS NOT NULL', 's.item_id > %s']
            params = [last_id]
            if target_server_id:
                conditions.append(registry.availability_sql('s'))
                params.extend([target_server_id, include_legacy_default])
            sql = (
                'SELECT s.item_id, s.title, s.author, s.album, s.tempo, s.energy, s.key, s.scale, e.embedding '
                'FROM score s JOIN embedding e ON e.item_id = s.item_id WHERE '
                + ' AND '.join(conditions)
                + ' ORDER BY s.item_id LIMIT %s'
            )
            params.append(_EMBEDDING_SCAN_PAGE)
            cur.execute(sql, tuple(params))
            batch = cur.fetchall()
            if not batch:
                break
            for row in batch:
                item_id = str(row[0]) if row[0] is not None else ''
                blob = row[8]
                if not item_id or not blob or item_id in excluded_ids:
                    continue
                try:
                    vector = np.frombuffer(bytes(blob), dtype=np.float32)
                except (TypeError, ValueError):
                    logger.warning(
                        'Playlist Suggestions: skipped an unreadable embedding for %s', item_id
                    )
                    continue
                if vector.size != dimension:
                    continue
                fit = recommender.candidate_fit(vector, profile)
                if fit is None:
                    continue
                candidate = {
                    'item_id': item_id,
                    'title': row[1],
                    'author': row[2],
                    'album': row[3],
                    'tempo': row[4],
                    'energy': row[5],
                    'key': row[6],
                    'scale': row[7],
                    'embedding_vector': vector,
                }
                if recommender.signature_for_row(candidate) in excluded_signatures:
                    continue
                entry = (fit, item_id, candidate)
                if len(heap) < cap:
                    heapq.heappush(heap, entry)
                elif (fit, item_id) > (heap[0][0], heap[0][1]):
                    heapq.heapreplace(heap, entry)
            last_id = str(batch[-1][0])
            if len(batch) < _EMBEDDING_SCAN_PAGE:
                break
    finally:
        cur.close()
    return [entry[2] for entry in heap]


def _rank_suggestions(profile, target_server_id, server, excluded_ids, excluded_signatures, limit):
    pool = _candidate_pool(limit, len(excluded_ids))
    neighbor_ids = _index_neighbor_ids(profile['centroid'], pool)
    index_rows = _rows_by_ids(neighbor_ids)
    ranked, provider_map = _rank_rows(
        index_rows, profile, excluded_ids, excluded_signatures, limit, target_server_id
    )
    if len(ranked) >= limit:
        return ranked, provider_map
    already_ids = set(excluded_ids) | {str(row['item_id']) for row in index_rows}
    include_legacy = bool(server.get('is_default')) if server else False
    try:
        scan_rows = _scan_embedding_candidates(
            profile,
            target_server_id,
            include_legacy,
            already_ids,
            excluded_signatures,
            limit,
        )
    except Exception as exc:
        logger.exception('Playlist Suggestions: embedding scan fallback failed')
        if not ranked:
            raise ServiceError(
                'Similarity search is unavailable right now. Check that the library has been analysed '
                'and that the music server is reachable, then try again.',
                503,
                'similarity_unavailable',
            ) from exc
        return ranked, provider_map
    if not scan_rows:
        return ranked, provider_map
    merged = {str(row['item_id']): row for row in index_rows}
    for row in scan_rows:
        merged.setdefault(str(row['item_id']), row)
    combined_ranked, combined_map = _rank_rows(
        list(merged.values()), profile, excluded_ids, excluded_signatures, limit, target_server_id
    )
    if combined_ranked:
        return combined_ranked, combined_map
    return ranked, provider_map


def _number_or_none(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _text_or_empty(value):
    if value is None:
        return ''
    return str(value).strip()


def _public_suggestion(row, provider_id):
    title = _text_or_empty(row.get('title')) or 'Unknown title'
    artist = _text_or_empty(row.get('author')) or 'Unknown artist'
    key = _text_or_empty(row.get('key'))
    scale = _text_or_empty(row.get('scale'))
    fit = _number_or_none(row.get('fit'))
    return {
        'item_id': str(provider_id),
        'title': title,
        'artist': artist,
        'album': _text_or_empty(row.get('album')),
        'tempo': _number_or_none(row.get('tempo')),
        'energy': _number_or_none(row.get('energy')),
        'key': key or None,
        'scale': scale or None,
        'fit': round(min(1.0, max(-1.0, fit)), 4) if fit is not None else 0.0,
    }


def suggest(playlist_id, limit=DEFAULT_LIMIT, server_id=None):
    playlist_id = _clean_id(playlist_id, 'Playlist id')
    limit = normalize_limit(limit)
    server = _selected_server(server_id)
    target_server_id = server.get('server_id') if server else None
    with _server_scope(server):
        playlist = _raw_playlists_for(playlist_id)
        provider_ids = _playlist_track_ids(playlist_id)
        playlist_info = {
            'id': playlist['id'],
            'name': playlist['name'],
            'track_count': len(provider_ids),
            'analyzed_count': 0,
        }
        result = {
            'playlist': playlist_info,
            'suggestions': [],
            'reason': _PLAYLIST_EMPTY,
            'limit': limit,
        }
        if not provider_ids:
            return result
        canonical_map = _canonical_map(provider_ids, target_server_id)
        canonical_ids = list(dict.fromkeys(canonical_map.values()))
        seed_rows = _tracks_by_ids(canonical_ids)
        profile = recommender.build_profile(seed_rows)
        playlist_info['analyzed_count'] = profile['seed_count']
        if profile['centroid'] is None:
            result['reason'] = _PLAYLIST_NO_ANALYSIS
            return result
        excluded_ids = set(canonical_ids)
        excluded_signatures = recommender.build_playlist_signatures(seed_rows)
        ranked, provider_map = _rank_suggestions(
            profile, target_server_id, server, excluded_ids, excluded_signatures, limit
        )
        suggestions = []
        for row in ranked:
            provider_id = provider_map.get(str(row.get('item_id')))
            if provider_id is None:
                continue
            suggestions.append(_public_suggestion(row, provider_id))
        result['suggestions'] = suggestions
        result['reason'] = _PLAYLIST_OK if suggestions else _PLAYLIST_NO_CANDIDATES
        return result


def _append_error_message():
    return (
        'Navidrome did not accept the song. Check that the playlist still exists and that '
        'the configured Navidrome user may edit it, then try again.'
    )


def _append_to_navidrome(playlist_id, provider_song_id):
    """Append one provider song id to an existing playlist using Navidrome itself.

    AudioMuse-AI's stock Navidrome backend already has the low-level
    ``_add_to_playlist`` helper (Subsonic ``updatePlaylist`` with
    ``songIdToAdd``); it does not expose a public append function. Calling the
    helper directly keeps the playlist id and existing entries and only adds
    the song at the end. The caller has already checked for duplicates and
    translated the catalogue id to Navidrome's own track id.
    """
    add_to_playlist = getattr(navidrome_backend, '_add_to_playlist', None)
    if not callable(add_to_playlist):
        raise ServiceError(
            'This AudioMuse-AI build does not provide the Navidrome playlist update helper '
            'needed to add songs to an existing playlist.',
            501,
            'append_unsupported',
        )
    return add_to_playlist(playlist_id, [provider_song_id])


def add_song(playlist_id, item_id, server_id=None):
    playlist_id = _clean_id(playlist_id, 'Playlist id')
    item_id = _clean_id(item_id, 'Song id')
    server = _selected_server(server_id)
    target_server_id = server.get('server_id') if server else None
    with _server_scope(server):
        playlist = _raw_playlists_for(playlist_id)
        existing_provider_ids = _playlist_track_ids(playlist_id)
        canonical_map = _canonical_map(existing_provider_ids, target_server_id)
        existing_canonical = set(canonical_map.values())
        target_map = registry.canonical_input_ids([item_id], target_server_id)
        canonical_id = target_map.get(item_id, item_id)
        base = {
            'ok': True,
            'playlist_id': playlist['id'],
            'playlist_name': playlist['name'],
            'item_id': item_id,
        }
        if canonical_id in existing_canonical:
            return {
                **base,
                'added': False,
                'already_present': True,
                'track_count': len(existing_provider_ids),
                'track_count_confirmed': True,
            }
        available = registry.translate_ids([canonical_id], target_server_id)
        if canonical_id not in available:
            raise ServiceError(
                'That song is not available on the selected music server. Refresh the suggestions and try again.',
                404,
                'song_not_found',
            )
        provider_song_id = str(available[canonical_id])
        try:
            added = _append_to_navidrome(playlist_id, provider_song_id)
        except ServiceError:
            raise
        except Exception as exc:
            logger.exception(
                'Playlist Suggestions: appending %s to Navidrome playlist %s failed',
                item_id,
                playlist_id,
            )
            raise ServiceError(_append_error_message(), 502, 'append_failed') from exc
        if not added:
            logger.warning(
                'Playlist Suggestions: Navidrome append returned failure for playlist %s',
                playlist_id,
            )
            raise ServiceError(_append_error_message(), 502, 'append_failed')
        track_count = len(existing_provider_ids) + 1
        track_count_confirmed = False
        try:
            after_provider_ids = mediaserver.get_playlist_track_ids(playlist_id)
        except Exception:
            logger.exception(
                'Playlist Suggestions: reading playlist %s after appending failed; '
                'reporting the pre-append count plus one',
                playlist_id,
            )
            after_provider_ids = None
        if after_provider_ids is not None and len(after_provider_ids) > len(existing_provider_ids):
            track_count = len(after_provider_ids)
            track_count_confirmed = True
        return {
            **base,
            'added': True,
            'already_present': False,
            'track_count': track_count,
            'track_count_confirmed': track_count_confirmed,
        }
