# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Unit tests for the Playlist Suggestions service layer.

Exercises Navidrome-only server selection, playlist normalisation, the
playlist-profile ranking flow, the IVF index path and its keyset-paged embedding
scan fallback, provider-id translation boundaries, and the idempotent append
operation without touching a real database, media server or Flask request.

Main Features:
* Pure fake provider, registry and IDF functions exercised in-process.
* Only Navidrome servers are offered; other server types are rejected and a
  configuration without Navidrome reports ``navidrome_required``.
* Recommendation order and fit values are checked against hand-computable
  vectors; existing, duplicate and over-capped songs are filtered out.
* Append checks canonical id translation, duplicate clicks, the stock Navidrome
  ``_add_to_playlist`` helper, failed appends and a missing helper.
"""

import importlib.util
import sys
import types
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

_PLUGIN_DIR = Path(__file__).resolve().parents[2] / 'plugins' / 'playlist_suggestions'
_MODULE_NAME = 'playlist_suggestions_service_under_test'


def _load_plugin():
    if _MODULE_NAME in sys.modules:
        return sys.modules[_MODULE_NAME]
    spec = importlib.util.spec_from_file_location(
        _MODULE_NAME,
        _PLUGIN_DIR / '__init__.py',
        submodule_search_locations=[str(_PLUGIN_DIR)],
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[_MODULE_NAME] = module
    spec.loader.exec_module(module)
    return module


plugin = _load_plugin()
service = plugin.service
ServiceError = service.ServiceError

SERVERS = [
    {
        'server_id': 'srv-home',
        'name': 'Home',
        'server_type': 'navidrome',
        'is_default': True,
        'creds': {},
    },
    {
        'server_id': 'srv-cabin',
        'name': 'Cabin',
        'server_type': 'navidrome',
        'is_default': False,
        'creds': {},
    },
]

MIXED_SERVERS = [
    {
        'server_id': 'srv-home',
        'name': 'Home',
        'server_type': 'jellyfin',
        'is_default': True,
        'creds': {},
    },
    {
        'server_id': 'srv-cabin',
        'name': 'Cabin',
        'server_type': 'navidrome',
        'is_default': False,
        'creds': {},
    },
    {
        'server_id': 'srv-plex',
        'name': 'Plex',
        'server_type': 'plex',
        'is_default': False,
        'creds': {},
    },
]

NON_NAVIDROME_SERVERS = [
    {
        'server_id': 'srv-home',
        'name': 'Home',
        'server_type': 'jellyfin',
        'is_default': True,
        'creds': {},
    },
    {
        'server_id': 'srv-plex',
        'name': 'Plex',
        'server_type': 'plex',
        'is_default': False,
        'creds': {},
    },
]


class FakeRegistry:
    def __init__(self):
        self.canonical = {}
        self.provider = None
        self.translate_calls = []
        self.canonical_calls = []

    def canonical_input_ids(self, item_ids, server_id=None, conn=None):
        ids = [str(item_id) for item_id in item_ids]
        self.canonical_calls.append((ids, server_id))
        return {item_id: self.canonical.get(item_id, item_id) for item_id in ids}

    def translate_ids(self, item_ids, server_id=None, conn=None):
        ids = [str(item_id) for item_id in item_ids]
        self.translate_calls.append((ids, server_id))
        if self.provider is None:
            return {item_id: item_id for item_id in ids}
        return {item_id: self.provider[item_id] for item_id in ids if item_id in self.provider}

    def availability_sql(self, alias='s'):
        return f'{alias}.item_id = %s OR %s'


@pytest.fixture
def env(monkeypatch):
    scopes = []

    @contextmanager
    def fake_use_server(server_id):
        scopes.append(server_id)
        yield server_id

    monkeypatch.setattr(service.plugin_api, 'use_server', fake_use_server)
    monkeypatch.setattr(service.plugin_api, 'list_servers', lambda: [dict(row) for row in SERVERS])
    monkeypatch.setattr(service.plugin_api.config, 'MAX_SONGS_PER_ARTIST', 3)
    registry = FakeRegistry()
    monkeypatch.setattr(service, 'registry', registry)
    return SimpleNamespace(svc=service, scopes=scopes, registry=registry, monkeypatch=monkeypatch)


def _row(item_id, vector, title=None, author=None, **extra):
    row = {
        'item_id': item_id,
        'title': title if title is not None else f'Title {item_id}',
        'author': author if author is not None else f'Artist {item_id}',
        'album': f'Album {item_id}',
        'tempo': 120.0,
        'energy': 0.6,
        'key': 'C',
        'scale': 'major',
        'embedding_vector': None if vector is None else np.asarray(vector, dtype=np.float32),
    }
    row.update(extra)
    return row


def _playlist(playlist_id='pl-1', name='Road Trip', count=2):
    raw = {'Id': playlist_id, 'Name': name}
    if count is not None:
        raw['ChildCount'] = count
    return raw


def _providers(env, *, playlists, tracks, add=None, add_exc=None, add_available=True):
    calls = SimpleNamespace(
        playlists=0,
        track_reads=[],
        add_calls=[],
        tracks_by_ids=[],
    )

    def get_all_playlists():
        calls.playlists += 1
        return list(playlists)

    def get_playlist_track_ids(playlist_id):
        calls.track_reads.append(playlist_id)
        return list(tracks)

    env.monkeypatch.setattr(service.mediaserver, 'get_all_playlists', get_all_playlists)
    env.monkeypatch.setattr(service.mediaserver, 'get_playlist_track_ids', get_playlist_track_ids)

    def forbidden(*args, **kwargs):
        pytest.fail('add_song must only use Navidrome _add_to_playlist; it must never rewrite the playlist')

    env.monkeypatch.setattr(
        service.mediaserver, 'create_or_replace_playlist', forbidden, raising=False
    )

    if add_available:
        def add_to_playlist(playlist_id, item_ids):
            calls.add_calls.append((playlist_id, list(item_ids)))
            if add_exc is not None:
                raise add_exc
            if add is not None:
                return add(playlist_id, item_ids)
            return True

        backend = SimpleNamespace(_add_to_playlist=add_to_playlist)
    else:
        backend = SimpleNamespace()
    env.monkeypatch.setattr(service, 'navidrome_backend', backend)
    return calls


def _set_servers(env, rows):
    env.monkeypatch.setattr(
        service.plugin_api, 'list_servers', lambda: [dict(row) for row in rows]
    )


def _install_ivf(env, neighbors, calls=None):
    fake_ivf = types.ModuleType('tasks.ivf_manager')

    def find_nearest_neighbors_by_vector(vector, n=100, eliminate_duplicates=None):
        if calls is not None:
            calls.append((np.asarray(vector, dtype=np.float32).copy(), n, eliminate_duplicates))
        return [dict(neighbor) for neighbor in neighbors]

    fake_ivf.find_nearest_neighbors_by_vector = find_nearest_neighbors_by_vector
    env.monkeypatch.setitem(sys.modules, 'tasks.ivf_manager', fake_ivf)
    import tasks
    env.monkeypatch.setattr(tasks, 'ivf_manager', fake_ivf, raising=False)
    return fake_ivf


class _FakeCursor:
    def __init__(self, batches):
        self._batches = list(batches)
        self.executed = []
        self.closed = False

    def execute(self, sql, params=None):
        self.executed.append((sql, tuple(params or ())))

    def fetchall(self):
        return self._batches.pop(0) if self._batches else []

    def close(self):
        self.closed = True


def _install_scan_db(env, batches, cursor_out=None):
    cursor = _FakeCursor(batches)
    if cursor_out is not None:
        cursor_out.append(cursor)

    def get_db():
        return SimpleNamespace(cursor=lambda: cursor)

    env.monkeypatch.setattr(service.plugin_api, 'get_db', get_db)
    return cursor


def _track_lookup(env, rows_by_id, calls=None):
    def get_tracks_by_ids(item_ids):
        if calls is not None:
            calls.append(list(item_ids))
        return [dict(rows_by_id[item_id]) for item_id in item_ids if item_id in rows_by_id]

    env.monkeypatch.setattr(service.plugin_api, 'get_tracks_by_ids', get_tracks_by_ids)
    return get_tracks_by_ids


def _call_suggest(env, **kwargs):
    return env.svc.suggest(**kwargs)


def _call_server_operation(env, operation, server_id=None):
    if operation == 'list_playlists':
        return env.svc.list_playlists(server_id=server_id)
    if operation == 'suggest':
        return env.svc.suggest('pl-1', server_id=server_id)
    if operation == 'add_song':
        return env.svc.add_song('pl-1', 'c1', server_id=server_id)
    raise AssertionError(f'unknown operation: {operation}')


class TestPlaylistListing:
    def test_lists_normalized_playlists_sorted_and_scoped(self, env):
        _providers(
            env,
            playlists=[
                {'Id': 3, 'Name': 'Zeta', 'ChildCount': 4},
                {'Id': '1', 'Name': 'Alpha', 'songCount': '7'},
                {'Id': '2', 'Name': 'alpha'},
                {'Id': '1', 'Name': 'Duplicate'},
                {'Name': 'No id'},
            ],
            tracks=[],
        )
        result = env.svc.list_playlists(server_id='srv-cabin')
        assert env.scopes == ['srv-cabin']
        assert result['server'] == {
            'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False,
        }
        assert result['playlists'] == [
            {'id': '1', 'name': 'Alpha', 'track_count': 7},
            {'id': '2', 'name': 'alpha', 'track_count': None},
            {'id': '3', 'name': 'Zeta', 'track_count': 4},
        ]

    def test_default_server_used_when_no_server_requested(self, env):
        _providers(env, playlists=[_playlist()], tracks=[])
        result = env.svc.list_playlists()
        assert env.scopes == ['srv-home']
        assert result['server']['id'] == 'srv-home'

    def test_unknown_server_is_rejected(self, env):
        with pytest.raises(ServiceError) as caught:
            env.svc.list_playlists(server_id='missing')
        assert caught.value.status == 400
        assert caught.value.code == 'unknown_server'

    def test_provider_exception_becomes_media_server_error(self, env):
        def broken():
            raise RuntimeError('connection refused')

        env.monkeypatch.setattr(service.mediaserver, 'get_all_playlists', broken)
        with pytest.raises(ServiceError) as caught:
            env.svc.list_playlists()
        assert caught.value.status == 502
        assert caught.value.code == 'media_server_error'


class TestNavidromeOnlyServerSelection:
    def test_server_options_only_returns_navidrome_public_dicts(self, env):
        _set_servers(env, [
            {
                'server_id': 'srv-home',
                'name': 'Home',
                'server_type': 'jellyfin',
                'is_default': True,
                'creds': {'password': 'secret'},
            },
            {
                'server_id': 'srv-cabin',
                'name': 'Cabin',
                'server_type': 'navidrome',
                'is_default': False,
                'creds': {'password': 'secret'},
            },
            {
                'server_id': 'srv-plex',
                'name': 'Plex',
                'server_type': 'plex',
                'is_default': False,
                'creds': {},
            },
            {
                'server_id': 'srv-unconfigured',
                'name': 'Unconfigured',
                'is_default': False,
                'creds': {},
            },
        ])

        assert env.svc.server_options() == [
            {'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False},
        ]

    def test_default_navidrome_is_used_when_it_is_flagged_default(self, env):
        _set_servers(env, [
            {
                'server_id': 'srv-home',
                'name': 'Home',
                'server_type': 'jellyfin',
                'is_default': True,
                'creds': {},
            },
            {
                'server_id': 'srv-cabin',
                'name': 'Cabin',
                'server_type': 'navidrome',
                'is_default': False,
                'creds': {},
            },
            {
                'server_id': 'srv-den',
                'name': 'Den',
                'server_type': 'navidrome',
                'is_default': True,
                'creds': {},
            },
        ])
        _providers(env, playlists=[_playlist()], tracks=[])

        result = env.svc.list_playlists()

        assert env.scopes == ['srv-den']
        assert result['server']['id'] == 'srv-den'

    @pytest.mark.parametrize('operation', ['list_playlists', 'suggest', 'add_song'])
    def test_operations_fall_back_to_first_navidrome_when_default_is_other_type(
        self, env, operation
    ):
        _set_servers(env, MIXED_SERVERS)
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, {})

        result = _call_server_operation(env, operation)

        assert env.scopes == ['srv-cabin']
        if operation == 'list_playlists':
            assert result['server']['id'] == 'srv-cabin'
            assert calls.add_calls == []
        elif operation == 'suggest':
            assert result['reason'] == 'no_analysis'
            assert calls.add_calls == []
        else:
            assert result['added'] is True
            assert calls.add_calls == [('pl-1', ['c1'])]

    @pytest.mark.parametrize('requested', ['srv-home', 'Home', 'home', 'srv-plex'])
    def test_explicit_non_navidrome_server_is_rejected(self, env, requested):
        _set_servers(env, MIXED_SERVERS)
        calls = _providers(env, playlists=[_playlist()], tracks=[])

        with pytest.raises(ServiceError) as caught:
            env.svc.list_playlists(server_id=requested)

        assert caught.value.status == 400
        assert caught.value.code == 'unsupported_server'
        assert 'only supports Navidrome' in caught.value.message
        assert env.scopes == []
        assert calls.playlists == 0

    @pytest.mark.parametrize('operation', ['list_playlists', 'suggest', 'add_song'])
    def test_operations_reject_explicit_non_navidrome_server(self, env, operation):
        _set_servers(env, MIXED_SERVERS)
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])

        with pytest.raises(ServiceError) as caught:
            _call_server_operation(env, operation, server_id='srv-home')

        assert caught.value.status == 400
        assert caught.value.code == 'unsupported_server'
        assert 'only supports Navidrome' in caught.value.message
        assert env.scopes == []
        assert calls.playlists == 0
        assert calls.track_reads == []
        assert calls.add_calls == []

    @pytest.mark.parametrize('operation', ['list_playlists', 'suggest', 'add_song'])
    def test_operations_require_navidrome_when_none_configured(self, env, operation):
        _set_servers(env, NON_NAVIDROME_SERVERS)
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])

        assert env.svc.server_options() == []
        with pytest.raises(ServiceError) as caught:
            _call_server_operation(env, operation)

        assert caught.value.status == 400
        assert caught.value.code == 'navidrome_required'
        assert 'Navidrome' in caught.value.message
        assert env.scopes == []
        assert calls.playlists == 0
        assert calls.track_reads == []
        assert calls.add_calls == []


class TestSuggestionRanking:
    def test_ranks_by_average_similarity_and_returns_provider_ids(self, env):
        seed_rows = {
            'p1': _row('p1', [1, 0, 0], 'Opening', 'Seed One'),
            'p2': _row('p2', [0, 1, 0], 'Second', 'Seed Two'),
        }
        candidate_rows = {
            'c1': _row('c1', [1, 1, 0], 'Best Fit', 'Band A', tempo=118.0, energy=0.81),
            'c2': _row('c2', [1, 0.3, 0], 'Runner Up', 'Band B'),
            'c3': _row('c3', [0, 0, 1], 'Different', 'Band C'),
        }
        rows = {**seed_rows, **candidate_rows}
        calls = SimpleNamespace(tracks=[])
        _providers(env, playlists=[_playlist(count=2)], tracks=['p1', 'p2'])
        _track_lookup(env, rows, calls.tracks)
        ivf_calls = []
        _install_ivf(env, [{'item_id': 'p1'}, {'item_id': 'c3'}, {'item_id': 'c2'}, {'item_id': 'c1'}], ivf_calls)
        monkeypatch = env.monkeypatch
        monkeypatch.setattr(service, '_scan_embedding_candidates', lambda *a, **k: pytest.fail('scan should not run'))

        result = _call_suggest(env, playlist_id='pl-1', limit=3)

        assert env.scopes == ['srv-home']
        assert result['reason'] == 'ok'
        assert result['playlist'] == {
            'id': 'pl-1', 'name': 'Road Trip', 'track_count': 2, 'analyzed_count': 2,
        }
        assert result['limit'] == 3
        titles = [row['title'] for row in result['suggestions']]
        assert titles == ['Best Fit', 'Runner Up', 'Different']
        assert [row['item_id'] for row in result['suggestions']] == ['c1', 'c2', 'c3']
        fit_values = [row['fit'] for row in result['suggestions']]
        assert fit_values[0] == pytest.approx(0.7071, abs=1e-4)
        assert fit_values[1] == pytest.approx(0.6226, abs=1e-3)
        assert fit_values[2] == pytest.approx(0.0, abs=1e-4)
        best = result['suggestions'][0]
        assert best == {
            'item_id': 'c1',
            'title': 'Best Fit',
            'artist': 'Band A',
            'album': 'Album c1',
            'tempo': 118.0,
            'energy': 0.81,
            'key': 'C',
            'scale': 'major',
            'fit': 0.7071,
        }
        assert ivf_calls[0][2] is True
        assert np.allclose(ivf_calls[0][0], np.array([1, 1, 0], dtype=np.float32) / np.sqrt(2))
        assert ivf_calls[0][1] >= 3
        assert calls.tracks == [['p1', 'p2'], ['p1', 'c3', 'c2', 'c1']]

    def test_excludes_existing_duplicate_and_over_capped_songs(self, env):
        seed_rows = {'p1': _row('p1', [1, 0, 0], 'Known Song', 'Known Artist')}
        candidate_rows = {
            'c1': _row('c1', [1, 0.1, 0], '  Known   Song ', 'known artist'),
            'c2': _row('c2', [1, 0.2, 0], 'Clone A', 'Same Band'),
            'c3': _row('c3', [1, 0.3, 0], 'Clone B', 'Same Band'),
            'c4': _row('c4', [1, 0.4, 0], 'Clone C', 'Same Band'),
            'c5': _row('c5', [1, 0.5, 0], 'Clone D', 'Same Band'),
            'c6': _row('c6', [1, 0.6, 0], 'Other Band Song', 'Different Band'),
        }
        rows = {**seed_rows, **candidate_rows}
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, rows)
        _install_ivf(env, [{'item_id': item_id} for item_id in ['p1', *candidate_rows]])
        env.monkeypatch.setattr(service, '_scan_embedding_candidates', lambda *a, **k: [])
        env.monkeypatch.setattr(service.plugin_api.config, 'MAX_SONGS_PER_ARTIST', 2)

        result = _call_suggest(env, playlist_id='pl-1', limit=10)

        ids = [row['item_id'] for row in result['suggestions']]
        assert 'p1' not in ids
        assert 'c1' not in ids
        assert ids.count('c2') == 1
        assert ids.count('c3') == 1
        assert 'c4' not in ids and 'c5' not in ids
        assert 'c6' in ids
        assert ids == ['c2', 'c3', 'c6']

    def test_fewer_candidates_than_requested_still_ok(self, env):
        seed_rows = {'p1': _row('p1', [1, 0, 0])}
        candidate_rows = {'c1': _row('c1', [1, 0.1, 0])}
        rows = {**seed_rows, **candidate_rows}
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, rows)
        _install_ivf(env, [{'item_id': 'c1'}])
        scan_calls = []
        env.monkeypatch.setattr(
            service, '_scan_embedding_candidates',
            lambda *args, **kwargs: scan_calls.append(args) or [],
        )

        result = _call_suggest(env, playlist_id='pl-1', limit=5)

        assert result['reason'] == 'ok'
        assert [row['item_id'] for row in result['suggestions']] == ['c1']
        assert len(scan_calls) == 1

    def test_analyzed_count_ignores_unusable_embeddings(self, env):
        seed_rows = {
            'p1': _row('p1', [1, 0, 0]),
            'p2': _row('p2', None),
            'p3': _row('p3', [0, 0, 0]),
        }
        candidate_rows = {'c1': _row('c1', [1, 0.1, 0])}
        rows = {**seed_rows, **candidate_rows}
        _providers(env, playlists=[_playlist(count=3)], tracks=['p1', 'p2', 'p3'])
        _track_lookup(env, rows)
        _install_ivf(env, [{'item_id': 'c1'}])
        env.monkeypatch.setattr(service, '_scan_embedding_candidates', lambda *a, **k: [])

        result = _call_suggest(env, playlist_id='pl-1', limit=3)

        assert result['playlist']['track_count'] == 3
        assert result['playlist']['analyzed_count'] == 1
        assert [row['item_id'] for row in result['suggestions']] == ['c1']

    def test_all_songs_already_in_playlist_reports_no_candidates(self, env):
        seed_rows = {'p1': _row('p1', [1, 0, 0]), 'p2': _row('p2', [0, 1, 0])}
        _providers(env, playlists=[_playlist(count=2)], tracks=['p1', 'p2'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [{'item_id': 'p1'}, {'item_id': 'p2'}])
        env.monkeypatch.setattr(service, '_scan_embedding_candidates', lambda *a, **k: [])

        result = _call_suggest(env, playlist_id='pl-1', limit=4)

        assert result['reason'] == 'no_candidates'
        assert result['suggestions'] == []
        assert result['playlist']['analyzed_count'] == 2

    def test_empty_playlist_does_not_read_tracks(self, env):
        _providers(env, playlists=[_playlist(count=0)], tracks=[])
        env.monkeypatch.setattr(
            service.plugin_api, 'get_tracks_by_ids',
            lambda ids: pytest.fail('no track lookup expected for an empty playlist'),
        )

        result = _call_suggest(env, playlist_id='pl-1')

        assert result['reason'] == 'empty_playlist'
        assert result['suggestions'] == []
        assert result['playlist'] == {
            'id': 'pl-1', 'name': 'Road Trip', 'track_count': 0, 'analyzed_count': 0,
        }

    def test_playlist_without_any_analyzed_song_reports_no_analysis(self, env):
        _providers(env, playlists=[_playlist(count=2)], tracks=['p1', 'p2'])
        _track_lookup(env, {})
        env.monkeypatch.setattr(
            service, '_index_neighbor_ids',
            lambda centroid, pool: pytest.fail('no similarity query expected without seeds'),
        )

        result = _call_suggest(env, playlist_id='pl-1')

        assert result['reason'] == 'no_analysis'
        assert result['suggestions'] == []
        assert result['playlist']['track_count'] == 2
        assert result['playlist']['analyzed_count'] == 0

    def test_missing_playlist_returns_404(self, env):
        _providers(env, playlists=[_playlist()], tracks=[])
        with pytest.raises(ServiceError) as caught:
            env.svc.suggest('nope')
        assert caught.value.status == 404
        assert caught.value.code == 'playlist_not_found'

    def test_invalid_playlist_and_limit_are_rejected(self, env):
        with pytest.raises(ServiceError) as caught:
            env.svc.suggest(None)
        assert caught.value.status == 400
        with pytest.raises(ServiceError) as caught:
            env.svc.suggest('pl-1', limit=0)
        assert caught.value.status == 400
        with pytest.raises(ServiceError) as caught:
            env.svc.suggest('pl-1', limit=51)
        assert caught.value.status == 400
        with pytest.raises(ServiceError) as caught:
            env.svc.suggest('pl-1', limit='many')
        assert caught.value.status == 400
        assert env.scopes == []

    def test_default_limit_is_twelve(self, env):
        _providers(env, playlists=[_playlist(count=0)], tracks=[])
        result = env.svc.suggest('pl-1')
        assert result['limit'] == 12
        assert env.svc.normalize_limit(None) == 12
        assert env.svc.normalize_limit('7') == 7


class TestTranslationBoundaries:
    def test_canonical_inputs_are_used_for_seeds_and_provider_ids_for_output(self, env):
        registry = env.registry
        registry.canonical = {'prov-p1': 'canon-p1', 'prov-p2': 'canon-p2'}
        registry.provider = {
            'canon-p1': 'prov-p1',
            'canon-p2': 'prov-p2',
            'canon-c1': 'prov-c1',
            'canon-c2': 'prov-c2',
        }
        seed_rows = {
            'canon-p1': _row('canon-p1', [1, 0, 0]),
            'canon-c1': _row('canon-c1', [1, 1, 0]),
            'canon-c2': _row('canon-c2', [0, 1, 0]),
        }
        _providers(env, playlists=[_playlist(count=1)], tracks=['prov-p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [{'item_id': 'canon-c1'}, {'item_id': 'canon-c2'}])
        env.monkeypatch.setattr(service, '_scan_embedding_candidates', lambda *a, **k: [])

        result = env.svc.suggest('pl-1', limit=2, server_id='srv-cabin')

        assert env.scopes == ['srv-cabin']
        assert registry.canonical_calls == [(['prov-p1'], 'srv-cabin')]
        assert [row['item_id'] for row in result['suggestions']] == ['prov-c1', 'prov-c2']
        assert all(not row['item_id'].startswith('canon-') for row in result['suggestions'])
        assert registry.translate_calls[-1] == (['canon-c1', 'canon-c2'], 'srv-cabin')

    def test_candidates_missing_from_selected_server_are_dropped(self, env):
        registry = env.registry
        registry.provider = {'canon-c1': 'prov-c1'}
        seed_rows = {'canon-p1': _row('canon-p1', [1, 0, 0])}
        candidate_rows = {
            'canon-c1': _row('canon-c1', [1, 0, 0]),
            'canon-c2': _row('canon-c2', [1, 0.1, 0]),
        }
        rows = {**seed_rows, **candidate_rows}
        _providers(env, playlists=[_playlist(count=1)], tracks=['canon-p1'])
        _track_lookup(env, rows)
        _install_ivf(env, [{'item_id': 'canon-c1'}, {'item_id': 'canon-c2'}])
        env.monkeypatch.setattr(service, '_scan_embedding_candidates', lambda *a, **k: [])

        result = env.svc.suggest('pl-1', limit=2, server_id='srv-cabin')

        assert [row['item_id'] for row in result['suggestions']] == ['prov-c1']


class TestEmbeddingScanFallback:
    def _seed(self):
        return {'p1': _row('p1', [1, 0, 0])}

    def test_scan_runs_when_index_has_no_candidates(self, env):
        seed_rows = self._seed()
        scan_row_c1 = (1, 1, 0)
        seed_rows['c1'] = _row('c1', scan_row_c1, 'Scanned Fit', 'Scan Band')
        seed_rows['c2'] = _row('c2', [0, 1, 0], 'Far Away', 'Other Band')
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [])
        blob_c1 = np.asarray([1, 1, 0], dtype=np.float32).tobytes()
        blob_c2 = np.asarray([0, 1, 0], dtype=np.float32).tobytes()
        blob_p1 = np.asarray([1, 0, 0], dtype=np.float32).tobytes()
        batch = [
            ('p1', 'Known', 'Artist', 'Album', 100.0, 0.5, 'C', 'major', blob_p1),
            ('c1', 'Scanned Fit', 'Scan Band', 'Album', 111.0, 0.7, 'D', 'minor', blob_c1),
            ('c2', 'Far Away', 'Other Band', 'Album', 90.0, 0.2, None, None, blob_c2),
        ]
        cursors = []
        cursor = _install_scan_db(env, [batch], cursors)

        result = env.svc.suggest('pl-1', limit=2)

        assert result['reason'] == 'ok'
        assert [row['item_id'] for row in result['suggestions']] == ['c1', 'c2']
        assert result['suggestions'][0]['title'] == 'Scanned Fit'
        assert result['suggestions'][0]['tempo'] == 111.0
        assert result['suggestions'][0]['key'] == 'D'
        assert result['suggestions'][1]['key'] is None
        assert result['suggestions'][0]['fit'] == pytest.approx(0.7071, abs=1e-4)
        assert result['suggestions'][1]['fit'] == pytest.approx(0.0, abs=1e-4)
        assert cursor.closed is True
        assert len(cursor.executed) == 1
        sql, params = cursor.executed[0]
        assert 'JOIN embedding' in sql
        assert 'ORDER BY s.item_id LIMIT' in sql
        assert params == ('', 'srv-home', True, 2000)

    def test_scan_excludes_playlist_and_duplicate_signatures(self, env):
        seed_rows = {'p1': _row('p1', [1, 0, 0], 'Known', 'Artist')}
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [])
        blob = np.asarray([1, 0, 0], dtype=np.float32).tobytes()
        batch = [
            ('p1', 'Known', 'Artist', 'Album', 100.0, 0.5, 'C', 'major', blob),
            ('dur', '  KNOWN ', 'artist', 'Album', 100.0, 0.5, 'C', 'major', blob),
            ('c1', 'Fresh Song', 'New Artist', 'Album', 100.0, 0.5, 'C', 'major', blob),
        ]
        _install_scan_db(env, [batch])

        result = env.svc.suggest('pl-1', limit=2)

        assert [row['item_id'] for row in result['suggestions']] == ['c1']

    def test_scan_fills_up_when_index_returns_too_few(self, env):
        seed_rows = self._seed()
        seed_rows['c1'] = _row('c1', [1, 0.1, 0], 'Index Pick', 'Index Band')
        seed_rows['c2'] = _row('c2', [1, 0.2, 0], 'Scan Pick', 'Scan Band')
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [{'item_id': 'c1'}])
        blob = np.asarray([1, 0.2, 0], dtype=np.float32).tobytes()
        _install_scan_db(env, [[
            ('p1', 'Known', 'Artist', 'Album', 100.0, 0.5, 'C', 'major', blob),
            ('c1', 'Index Pick', 'Index Band', 'Album', 100.0, 0.5, 'C', 'major', blob),
            ('c2', 'Scan Pick', 'Scan Band', 'Album', 100.0, 0.5, 'C', 'major', blob),
        ]])

        result = env.svc.suggest('pl-1', limit=2)

        assert [row['item_id'] for row in result['suggestions']] == ['c1', 'c2']

    def test_scan_uses_secondary_server_legacy_flag(self, env):
        seed_rows = {'p1': _row('p1', [1, 0, 0]), 'c1': _row('c1', [1, 0.1, 0])}
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [])
        blob = np.asarray([1, 0.1, 0], dtype=np.float32).tobytes()
        cursors = []
        _install_scan_db(env, [[('c1', 'Title', 'Artist', 'Album', 100.0, 0.5, 'C', 'major', blob)]], cursors)

        env.svc.suggest('pl-1', limit=1, server_id='srv-cabin')

        assert cursors[0].executed[0][1] == ('', 'srv-cabin', False, 2000)

    def test_scan_pages_with_keyset_until_a_short_page(self, env):
        seed_rows = {'p1': _row('p1', [1, 0, 0])}
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [])
        env.monkeypatch.setattr(service, '_EMBEDDING_SCAN_PAGE', 2)
        blob_a = np.asarray([1, 0.2, 0], dtype=np.float32).tobytes()
        blob_b = np.asarray([1, 0.3, 0], dtype=np.float32).tobytes()
        blob_c = np.asarray([1, 0.1, 0], dtype=np.float32).tobytes()
        first_page = [
            ('a1', 'First Page A', 'Band A', 'Album', 100.0, 0.5, 'C', 'major', blob_a),
            ('a2', 'First Page B', 'Band B', 'Album', 100.0, 0.5, 'C', 'major', blob_b),
        ]
        second_page = [
            ('a3', 'Second Page', 'Band C', 'Album', 100.0, 0.5, 'C', 'major', blob_c),
        ]
        cursors = []
        _install_scan_db(env, [first_page, second_page, []], cursors)

        result = env.svc.suggest('pl-1', limit=3)

        assert [row['item_id'] for row in result['suggestions']] == ['a3', 'a1', 'a2']
        executed = cursors[0].executed
        assert len(executed) == 2
        assert executed[0][1] == ('', 'srv-home', True, 2)
        assert executed[1][1] == ('a2', 'srv-home', True, 2)

    def test_scan_failure_without_index_raises_503(self, env):
        seed_rows = self._seed()
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [])

        def broken_db():
            raise RuntimeError('postgres down')

        env.monkeypatch.setattr(service.plugin_api, 'get_db', broken_db)
        with pytest.raises(ServiceError) as caught:
            env.svc.suggest('pl-1', limit=3)
        assert caught.value.status == 503
        assert caught.value.code == 'similarity_unavailable'

    def test_scan_skips_wrong_dimension_and_malformed_embeddings(self, env):
        seed_rows = self._seed()
        _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        _track_lookup(env, seed_rows)
        _install_ivf(env, [])
        wrong = np.asarray([1, 0], dtype=np.float32).tobytes()
        malformed = b'\x01\x02\x03'
        good = np.asarray([1, 0, 0], dtype=np.float32).tobytes()
        batch = [
            ('bad-dim', 'Wrong', 'Artist', 'Album', 1.0, 1.0, None, None, wrong),
            ('bad-bytes', 'Malformed', 'Artist', 'Album', 1.0, 1.0, None, None, malformed),
            ('good', 'Good', 'Artist', 'Album', 1.0, 1.0, None, None, good),
        ]
        _install_scan_db(env, [batch])

        result = env.svc.suggest('pl-1', limit=3)

        assert [row['item_id'] for row in result['suggestions']] == ['good']


class TestAddToPlaylist:
    def test_appends_song_and_reports_new_count(self, env):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        result = env.svc.add_song('pl-1', 'c1')

        assert env.scopes == ['srv-home']
        assert calls.add_calls == [('pl-1', ['c1'])]
        assert calls.track_reads == ['pl-1', 'pl-1']
        assert result == {
            'ok': True,
            'added': True,
            'already_present': False,
            'playlist_id': 'pl-1',
            'playlist_name': 'Road Trip',
            'item_id': 'c1',
            'track_count': 2,
            'track_count_confirmed': False,
        }

    def test_concurrent_appends_report_the_post_append_track_count(self, env):
        calls = _providers(env, playlists=[_playlist(count=2)], tracks=['p1', 'p2'])
        reads = iter([['p1', 'p2'], ['p1', 'p2', 'c1', 'c2']])
        env.monkeypatch.setattr(
            service.mediaserver, 'get_playlist_track_ids', lambda playlist_id: next(reads)
        )

        result = env.svc.add_song('pl-1', 'c1')

        assert result['added'] is True
        assert result['track_count'] == 4
        assert result['track_count_confirmed'] is True
        assert calls.add_calls == [('pl-1', ['c1'])]

    def test_after_append_count_read_failure_falls_back_to_old_count_plus_one(self, env):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        original_read = service.mediaserver.get_playlist_track_ids
        read_calls = []

        def flaky_read(playlist_id):
            read_calls.append(playlist_id)
            if len(read_calls) > 1:
                raise RuntimeError('temporary media-server read failure')
            return original_read(playlist_id)

        env.monkeypatch.setattr(service.mediaserver, 'get_playlist_track_ids', flaky_read)

        result = env.svc.add_song('pl-1', 'c1')

        assert result['added'] is True
        assert result['track_count'] == 2
        assert result['track_count_confirmed'] is False
        assert len(read_calls) == 2
        assert calls.add_calls == [('pl-1', ['c1'])]

    def test_already_present_song_is_not_appended_again(self, env):
        calls = _providers(env, playlists=[_playlist(count=2)], tracks=['p1', 'p2'])
        result = env.svc.add_song('pl-1', 'p2')

        assert calls.add_calls == []
        assert result['ok'] is True
        assert result['added'] is False
        assert result['already_present'] is True
        assert result['track_count'] == 2
        assert result['track_count_confirmed'] is True
        assert env.registry.translate_calls == []

    def test_provider_id_is_translated_for_secondary_server(self, env):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['prov-p1'])
        env.registry.canonical = {'prov-p1': 'canon-p1', 'prov-c1': 'canon-c1'}
        env.registry.provider = {'canon-c1': 'prov-c1', 'canon-p1': 'prov-p1'}

        result = env.svc.add_song('pl-1', 'prov-c1', server_id='srv-cabin')

        assert env.scopes == ['srv-cabin']
        assert env.registry.canonical_calls == [
            (['prov-p1'], 'srv-cabin'),
            (['prov-c1'], 'srv-cabin'),
        ]
        assert env.registry.translate_calls == [(['canon-c1'], 'srv-cabin')]
        assert calls.add_calls == [('pl-1', ['prov-c1'])]
        assert result['item_id'] == 'prov-c1'
        assert result['added'] is True

    def test_canonical_id_already_on_secondary_server_is_detected(self, env):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['prov-p1'])
        env.registry.canonical = {'prov-p1': 'canon-p1'}
        env.registry.provider = {'canon-p1': 'prov-p1'}
        result = env.svc.add_song('pl-1', 'canon-p1', server_id='srv-cabin')

        assert calls.add_calls == []
        assert env.registry.translate_calls == []
        assert result['already_present'] is True
        assert result['added'] is False

    def test_song_unavailable_on_server_is_rejected_before_append(self, env):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'])
        env.registry.provider = {}
        with pytest.raises(ServiceError) as caught:
            env.svc.add_song('pl-1', 'c9')
        assert caught.value.status == 404
        assert caught.value.code == 'song_not_found'
        assert env.registry.translate_calls == [(['c9'], 'srv-home')]
        assert calls.add_calls == []
        assert calls.track_reads == ['pl-1']

    def test_append_returning_false_is_reported(self, env):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'], add=lambda *a: False)
        with pytest.raises(ServiceError) as caught:
            env.svc.add_song('pl-1', 'c1')
        assert caught.value.status == 502
        assert caught.value.code == 'append_failed'
        assert 'Navidrome did not accept the song' in caught.value.message
        assert calls.add_calls == [('pl-1', ['c1'])]
        assert calls.track_reads == ['pl-1']

    def test_append_exception_is_reported(self, env):
        calls = _providers(
            env, playlists=[_playlist(count=1)], tracks=['p1'],
            add_exc=RuntimeError('socket closed'),
        )
        with pytest.raises(ServiceError) as caught:
            env.svc.add_song('pl-1', 'c1')
        assert caught.value.status == 502
        assert caught.value.code == 'append_failed'
        assert 'Navidrome did not accept the song' in caught.value.message
        assert 'socket closed' not in caught.value.message
        assert calls.add_calls == [('pl-1', ['c1'])]
        assert calls.track_reads == ['pl-1']

    def test_append_helper_not_implemented_is_reported_as_append_failed(self, env):
        calls = _providers(
            env, playlists=[_playlist(count=1)], tracks=['p1'],
            add_exc=NotImplementedError('not supported'),
        )
        with pytest.raises(ServiceError) as caught:
            env.svc.add_song('pl-1', 'c1')
        assert caught.value.status == 502
        assert caught.value.code == 'append_failed'
        assert 'Navidrome did not accept the song' in caught.value.message
        assert calls.add_calls == [('pl-1', ['c1'])]

    @pytest.mark.parametrize(
        'backend',
        [
            None,
            SimpleNamespace(),
            SimpleNamespace(_add_to_playlist=None),
            SimpleNamespace(_add_to_playlist='not callable'),
        ],
        ids=['backend-none', 'no-helper', 'helper-none', 'helper-not-callable'],
    )
    def test_missing_navidrome_append_helper_is_reported_without_replacing(self, env, backend):
        calls = _providers(env, playlists=[_playlist(count=1)], tracks=['p1'], add_available=False)
        env.monkeypatch.setattr(service, 'navidrome_backend', backend)
        with pytest.raises(ServiceError) as caught:
            env.svc.add_song('pl-1', 'c1')
        assert caught.value.status == 501
        assert caught.value.code == 'append_unsupported'
        assert 'Navidrome playlist update helper' in caught.value.message
        assert calls.track_reads == ['pl-1']
        assert calls.add_calls == []

    def test_missing_playlist_is_reported_before_append(self, env):
        calls = _providers(env, playlists=[], tracks=[])
        with pytest.raises(ServiceError) as caught:
            env.svc.add_song('pl-1', 'c1')
        assert caught.value.status == 404
        assert caught.value.code == 'playlist_not_found'
        assert calls.track_reads == []
        assert calls.add_calls == []

    def test_invalid_add_inputs_are_rejected(self, env):
        calls = _providers(env, playlists=[_playlist()], tracks=[])
        for playlist_id, item_id in [(None, 'c1'), ('pl-1', None), ('', 'c1'), ('pl-1', ''), (5, 'c1'), ('pl-1', 5)]:
            with pytest.raises(ServiceError) as caught:
                env.svc.add_song(playlist_id, item_id)
            assert caught.value.status == 400
        assert env.scopes == []
        assert calls.playlists == 0
        assert calls.track_reads == []
        assert calls.add_calls == []


class TestStockNavidromeBackend:
    def test_service_uses_imported_stock_navidrome_backend_with_private_helper(self):
        backend = service.navidrome_backend
        assert backend is not None
        assert backend.__name__ == 'tasks.mediaserver.navidrome'
        assert callable(getattr(backend, '_add_to_playlist', None))


class TestRegister:
    def test_register_adds_blueprint_and_menu_item(self):
        ctx = SimpleNamespace(
            add_blueprint=lambda bp: setattr(ctx, 'blueprint', bp),
            add_menu_item=lambda label, endpoint, admin_only=False: ctx.menu.append((label, endpoint, admin_only)),
        )
        ctx.menu = []
        plugin.register(ctx)
        assert ctx.blueprint is plugin.bp
        assert ctx.blueprint.name == 'playlist_suggestions'
        assert ctx.menu == [('Playlist Suggestions', 'playlist_suggestions.home', False)]
