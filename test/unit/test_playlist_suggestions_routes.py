# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Unit tests for the Playlist Suggestions Flask routes and page wiring.

Runs the real blueprint, Jinja template and static asset routes on a small
Flask test app while replacing the service layer, server resolver and page
wrapper at their boundaries, so no database or media server is touched.

Main Features:
* Home page renders the plugin body through the stock core page wrapper and
  embeds the supported server selection, player URLs and limits the front-end
  reads.
* Playlist, suggestion and add endpoints pass the selected server through and
  turn service errors, including supported-server selection errors, into safe JSON
  error responses.
* Static assets are served under /plugins/playlist_suggestions/assets/.
"""

import importlib.util
import json
import re
import sys
from pathlib import Path

from flask import Flask, request
import pytest

_PLUGIN_DIR = Path(__file__).resolve().parents[2] / 'plugins' / 'playlist_suggestions'
_MODULE_NAME = 'playlist_suggestions_routes_under_test'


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
_REAL_SERVER_OPTIONS = service.server_options

SERVER_OPTIONS = [
    {'id': 'srv-home', 'name': 'Home', 'type': 'navidrome', 'is_default': True},
    {'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False},
    {'id': 'srv-jf', 'name': 'Jellyfin', 'type': 'jellyfin', 'is_default': False},
    {'id': 'srv-emby', 'name': 'Emby', 'type': 'emby', 'is_default': False},
    {'id': 'srv-plex', 'name': 'Plex', 'type': 'plex', 'is_default': False},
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
        'server_id': 'srv-emby',
        'name': 'Emby',
        'server_type': 'emby',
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
    {
        'server_id': 'srv-lyrion',
        'name': 'Lyrion',
        'server_type': 'lyrion',
        'is_default': False,
        'creds': {},
    },
]


@pytest.fixture
def rendered(monkeypatch):
    calls = []

    def fake_render_page(body, title=None, active='plugins', **kwargs):
        calls.append({'body': body, 'title': title, 'active': active, 'kwargs': kwargs})
        return '<!doctype html><html><body>' + body + '</body></html>'

    monkeypatch.setattr(plugin.plugin_api, 'render_page', fake_render_page)
    return calls


@pytest.fixture
def app(monkeypatch, rendered):
    app = Flask(__name__)
    app.config.update(TESTING=True)
    app.register_blueprint(plugin.bp, url_prefix='/plugins/playlist_suggestions')

    def fake_resolve(data=None):
        raw = None
        if isinstance(data, dict):
            raw = data.get('server') or data.get('server_id')
        if raw is None:
            raw = request.args.get('server') or request.args.get('server_id')
        if raw is None or raw == '':
            return None
        if raw == 'bad':
            raise ValueError("Unknown server 'bad'")
        return str(raw)

    monkeypatch.setattr(plugin.app_server_context, 'resolve_request_server_id', fake_resolve)
    monkeypatch.setattr(service, 'server_options', lambda: [dict(item) for item in SERVER_OPTIONS])
    return app


@pytest.fixture
def client(app):
    return app.test_client()


def _embedded_config(html):
    match = re.search(
        r'<script id="psi-config" type="application/json">(.*?)</script>',
        html,
        re.DOTALL,
    )
    assert match is not None
    return json.loads(match.group(1))


class TestHomePage:
    def test_home_renders_body_with_supported_server_and_player_config(self, client, rendered):
        response = client.get('/plugins/playlist_suggestions/')

        assert response.status_code == 200
        html = response.get_data(as_text=True)
        assert len(rendered) == 1
        assert rendered[0]['title'] is None
        assert rendered[0]['active'] == 'plugins'
        assert rendered[0]['kwargs'] == {}
        assert set(rendered[0]) == {'body', 'title', 'active', 'kwargs'}
        assert 'id="psi-app"' in html
        assert 'id="psi-playlist-select"' in html
        assert 'id="psi-config"' in html
        config = _embedded_config(html)
        assert config['pluginBase'] == '/plugins/playlist_suggestions/'
        assert config['playlistsUrl'] == '/plugins/playlist_suggestions/api/playlists'
        assert config['suggestionsUrl'] == '/plugins/playlist_suggestions/api/suggestions'
        assert config['addUrl'] == '/plugins/playlist_suggestions/api/add'
        assert config['audioPlayUrl'] == '/api/recording_search/play/'
        assert config['demoUrl'] == '/api/demo'
        assert config['serverId'] == 'srv-home'
        assert config['serverName'] == 'Home'
        assert config['multiServer'] is True
        assert config['servers'] == SERVER_OPTIONS
        assert config['defaultLimit'] == 12
        assert config['maxLimit'] == 50
        assert config['fallbackSeconds'] > 0

    def test_home_honours_explicit_server_selection(self, client, rendered):
        response = client.get('/plugins/playlist_suggestions/?server=srv-cabin')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['serverId'] == 'srv-cabin'
        assert config['serverName'] == 'Cabin'

    def test_home_honours_explicit_jellyfin_server_selection(self, client, rendered):
        response = client.get('/plugins/playlist_suggestions/?server=srv-jf')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['serverId'] == 'srv-jf'
        assert config['serverName'] == 'Jellyfin'

    def test_home_falls_back_to_default_for_unknown_server(self, client, rendered):
        response = client.get('/plugins/playlist_suggestions/?server=bad')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['serverId'] == 'srv-home'

    def test_home_falls_back_to_default_for_unsupported_server(self, client, rendered):
        response = client.get('/plugins/playlist_suggestions/?server=srv-lyrion')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['serverId'] == 'srv-home'
        assert config['serverName'] == 'Home'

    def test_home_single_server_config(self, client, rendered, monkeypatch):
        monkeypatch.setattr(service, 'server_options', lambda: [dict(SERVER_OPTIONS[0])])
        response = client.get('/plugins/playlist_suggestions/')

        config = _embedded_config(response.get_data(as_text=True))
        assert config['multiServer'] is False
        assert config['servers'] == [SERVER_OPTIONS[0]]

    def test_home_picks_first_supported_server_when_no_server_is_default(
        self, client, rendered, monkeypatch
    ):
        options = [
            {'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False},
            {'id': 'srv-jf', 'name': 'Jellyfin', 'type': 'jellyfin', 'is_default': False},
            {'id': 'srv-emby', 'name': 'Emby', 'type': 'emby', 'is_default': False},
        ]
        monkeypatch.setattr(service, 'server_options', lambda: options)
        response = client.get('/plugins/playlist_suggestions/')

        config = _embedded_config(response.get_data(as_text=True))
        assert config['serverId'] == 'srv-cabin'
        assert config['serverName'] == 'Cabin'
        assert config['multiServer'] is True

    def test_home_survives_registry_failure(self, client, rendered, monkeypatch):
        def broken_servers():
            raise RuntimeError('registry offline')

        monkeypatch.setattr(service, 'server_options', broken_servers)
        response = client.get('/plugins/playlist_suggestions/')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['serverId'] is None
        assert config['serverName'] == 'your music server'
        assert config['servers'] == []
        assert config['multiServer'] is False

    def test_home_config_lists_only_supported_servers(self, client, rendered, monkeypatch):
        monkeypatch.setattr(service, 'server_options', _REAL_SERVER_OPTIONS)
        monkeypatch.setattr(
            plugin.plugin_api, 'list_servers', lambda: [dict(row) for row in MIXED_SERVERS]
        )
        response = client.get('/plugins/playlist_suggestions/')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['servers'] == [
            {'id': 'srv-home', 'name': 'Home', 'type': 'jellyfin', 'is_default': True},
            {'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False},
            {'id': 'srv-emby', 'name': 'Emby', 'type': 'emby', 'is_default': False},
            {'id': 'srv-plex', 'name': 'Plex', 'type': 'plex', 'is_default': False},
        ]
        assert config['serverId'] == 'srv-home'
        assert config['serverName'] == 'Home'
        assert config['multiServer'] is True

    def test_home_config_without_supported_servers_uses_fallback_name(
        self, client, rendered, monkeypatch
    ):
        unsupported_rows = [
            {
                'server_id': 'srv-lyrion',
                'name': 'Lyrion',
                'server_type': 'lyrion',
                'is_default': True,
                'creds': {},
            },
        ]
        monkeypatch.setattr(service, 'server_options', _REAL_SERVER_OPTIONS)
        monkeypatch.setattr(
            plugin.plugin_api,
            'list_servers',
            lambda: [dict(row) for row in unsupported_rows],
        )
        response = client.get('/plugins/playlist_suggestions/')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['servers'] == []
        assert config['serverId'] is None
        assert config['serverName'] == 'your music server'
        assert config['multiServer'] is False

    def test_home_config_with_unsupported_default_uses_first_supported_server(
        self, client, rendered, monkeypatch
    ):
        rows = [
            {
                'server_id': 'srv-lyrion',
                'name': 'Lyrion',
                'server_type': 'lyrion',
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
                'server_id': 'srv-jf',
                'name': 'Jellyfin',
                'server_type': 'jellyfin',
                'is_default': False,
                'creds': {},
            },
        ]
        monkeypatch.setattr(service, 'server_options', _REAL_SERVER_OPTIONS)
        monkeypatch.setattr(
            plugin.plugin_api, 'list_servers', lambda: [dict(row) for row in rows]
        )
        response = client.get('/plugins/playlist_suggestions/')

        assert response.status_code == 200
        config = _embedded_config(response.get_data(as_text=True))
        assert config['servers'] == [
            {'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False},
            {'id': 'srv-jf', 'name': 'Jellyfin', 'type': 'jellyfin', 'is_default': False},
        ]
        assert config['serverId'] == 'srv-cabin'
        assert config['serverName'] == 'Cabin'
        assert config['multiServer'] is True


class TestPlaylistsApi:
    def test_lists_playlists_for_selected_server(self, client, monkeypatch):
        seen = {}

        def fake_list(server_id=None):
            seen['server_id'] = server_id
            return {
                'playlists': [{'id': 'pl-1', 'name': 'Road Trip', 'track_count': 23}],
                'server': {'id': 'srv-cabin', 'name': 'Cabin', 'type': 'navidrome', 'is_default': False},
            }

        monkeypatch.setattr(service, 'list_playlists', fake_list)
        response = client.get('/plugins/playlist_suggestions/api/playlists?server=srv-cabin')

        assert response.status_code == 200
        assert seen == {'server_id': 'srv-cabin'}
        assert response.get_json()['playlists'][0]['name'] == 'Road Trip'
        assert response.get_json()['server']['id'] == 'srv-cabin'

    def test_unknown_server_returns_json_400(self, client, monkeypatch):
        monkeypatch.setattr(
            service, 'list_playlists',
            lambda server_id=None: pytest.fail('service must not run for an unknown server'),
        )
        response = client.get('/plugins/playlist_suggestions/api/playlists?server=bad')

        assert response.status_code == 400
        assert response.get_json()['code'] == 'unknown_server'
        assert 'unknown server' in response.get_json()['error'].lower()

    def test_service_error_is_passed_through(self, client, monkeypatch):
        def broken(server_id=None):
            raise ServiceError('Music server unreachable.', 502, 'media_server_error')

        monkeypatch.setattr(service, 'list_playlists', broken)
        response = client.get('/plugins/playlist_suggestions/api/playlists')

        assert response.status_code == 502
        assert response.get_json() == {'error': 'Music server unreachable.', 'code': 'media_server_error'}

    @pytest.mark.parametrize(
        'code, message',
        [
            (
                'unsupported_server',
                'Playlist Suggestions only supports Navidrome, Jellyfin, Emby and Plex servers. '
                'Lyrion is not supported. Choose a supported server or add one in Settings > Servers.',
            ),
            (
                'supported_server_required',
                'Playlist Suggestions requires one of these music servers: Navidrome, Jellyfin, '
                'Emby and Plex. Add a supported server in Settings > Servers, then reload this page.',
            ),
        ],
    )
    def test_server_selection_errors_are_passed_through(
        self, client, monkeypatch, code, message
    ):
        def broken(server_id=None):
            raise ServiceError(message, 400, code)

        monkeypatch.setattr(service, 'list_playlists', broken)
        response = client.get('/plugins/playlist_suggestions/api/playlists')

        assert response.status_code == 400
        assert response.get_json() == {'error': message, 'code': code}

    def test_unexpected_error_is_generic_500(self, client, monkeypatch):
        def broken(server_id=None):
            raise RuntimeError('secret database password appeared here')

        monkeypatch.setattr(service, 'list_playlists', broken)
        response = client.get('/plugins/playlist_suggestions/api/playlists')

        assert response.status_code == 500
        payload = response.get_json()
        assert payload['code'] == 'internal_error'
        assert 'secret' not in json.dumps(payload)
        assert 'Check the container logs' in payload['error']


class TestSuggestionsApi:
    def test_suggestions_pass_playlist_limit_and_server(self, client, monkeypatch):
        seen = {}
        payload = {
            'playlist': {'id': 'pl 1', 'name': 'Road Trip', 'track_count': 2, 'analyzed_count': 1},
            'suggestions': [{'item_id': 'prov-c1', 'title': 'Fit', 'artist': 'Band', 'fit': 0.9}],
            'reason': 'ok',
            'limit': 7,
        }

        def fake_suggest(playlist_id, limit=None, server_id=None):
            seen.update(playlist_id=playlist_id, limit=limit, server_id=server_id)
            return payload

        monkeypatch.setattr(service, 'suggest', fake_suggest)
        response = client.get(
            '/plugins/playlist_suggestions/api/suggestions?playlist=pl%201&limit=7&server=srv-cabin'
        )

        assert response.status_code == 200
        assert seen == {'playlist_id': 'pl 1', 'limit': '7', 'server_id': 'srv-cabin'}
        assert response.get_json() == payload

    def test_missing_playlist_id_returns_json_400(self, client):
        response = client.get('/plugins/playlist_suggestions/api/suggestions')

        assert response.status_code == 400
        payload = response.get_json()
        assert payload['code'] == 'invalid_request'
        assert 'playlist' in payload['error'].lower()

    def test_invalid_limit_returns_json_400(self, client):
        response = client.get('/plugins/playlist_suggestions/api/suggestions?playlist=pl-1&limit=999')

        assert response.status_code == 400
        assert response.get_json()['code'] == 'invalid_request'

    def test_missing_playlist_returns_json_404(self, client, monkeypatch):
        def missing(playlist_id, limit=None, server_id=None):
            raise ServiceError('That playlist was not found.', 404, 'playlist_not_found')

        monkeypatch.setattr(service, 'suggest', missing)
        response = client.get('/plugins/playlist_suggestions/api/suggestions?playlist=pl-gone')

        assert response.status_code == 404
        assert response.get_json() == {'error': 'That playlist was not found.', 'code': 'playlist_not_found'}

    def test_unsupported_server_error_is_passed_through(self, client, monkeypatch):
        def unsupported(playlist_id, limit=None, server_id=None):
            raise ServiceError(
                'Playlist Suggestions only supports Navidrome, Jellyfin, Emby and Plex servers. '
                'Lyrion is not supported. Choose a supported server or add one in Settings > Servers.',
                400,
                'unsupported_server',
            )

        monkeypatch.setattr(service, 'suggest', unsupported)
        response = client.get(
            '/plugins/playlist_suggestions/api/suggestions?playlist=pl-1&server=srv-lyrion'
        )

        assert response.status_code == 400
        assert response.get_json() == {
            'error': (
                'Playlist Suggestions only supports Navidrome, Jellyfin, Emby and Plex servers. '
                'Lyrion is not supported. Choose a supported server or add one in Settings > Servers.'
            ),
            'code': 'unsupported_server',
        }

    def test_unexpected_suggest_error_is_generic_500(self, client, monkeypatch):
        def broken(*args, **kwargs):
            raise RuntimeError('internal stack detail')

        monkeypatch.setattr(service, 'suggest', broken)
        response = client.get('/plugins/playlist_suggestions/api/suggestions?playlist=pl-1')

        assert response.status_code == 500
        payload = response.get_json()
        assert payload['code'] == 'internal_error'
        assert 'internal stack detail' not in json.dumps(payload)


class TestAddApi:
    def test_add_posts_selected_playlist_song_and_server(self, client, monkeypatch):
        seen = {}
        payload = {
            'ok': True, 'added': True, 'already_present': False,
            'playlist_id': 'pl-1', 'playlist_name': 'Road Trip',
            'item_id': 'prov-c1', 'track_count': 24,
        }

        def fake_add(playlist_id, item_id, server_id=None):
            seen.update(playlist_id=playlist_id, item_id=item_id, server_id=server_id)
            return payload

        monkeypatch.setattr(service, 'add_song', fake_add)
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'item_id': 'prov-c1', 'server': 'srv-cabin'},
        )

        assert response.status_code == 200
        assert seen == {'playlist_id': 'pl-1', 'item_id': 'prov-c1', 'server_id': 'srv-cabin'}
        assert response.get_json() == payload

    def test_add_without_json_body_returns_400(self, client, monkeypatch):
        monkeypatch.setattr(service, 'add_song', lambda *a, **k: pytest.fail('service must not run'))
        response = client.post('/plugins/playlist_suggestions/api/add', data='not json', content_type='text/plain')

        assert response.status_code == 400
        assert response.get_json()['code'] == 'invalid_request'

    def test_add_missing_item_is_rejected(self, client, monkeypatch):
        monkeypatch.setattr(plugin.plugin_api, 'list_servers', lambda: [])
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'server': 'srv-cabin'},
        )

        assert response.status_code == 400
        assert response.get_json()['code'] == 'invalid_request'
        assert 'song id' in response.get_json()['error'].lower()

    def test_add_duplicate_returns_success_without_adding(self, client, monkeypatch):
        def fake_add(playlist_id, item_id, server_id=None):
            return {
                'ok': True, 'added': False, 'already_present': True,
                'playlist_id': playlist_id, 'playlist_name': 'Road Trip',
                'item_id': item_id, 'track_count': 23,
            }

        monkeypatch.setattr(service, 'add_song', fake_add)
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'item_id': 'prov-c1'},
        )

        assert response.status_code == 200
        assert response.get_json()['already_present'] is True
        assert response.get_json()['added'] is False

    def test_add_service_error_returns_502_payload(self, client, monkeypatch):
        def broken(playlist_id, item_id, server_id=None):
            raise ServiceError(
                'The music server did not accept the song. Check that the playlist still exists '
                'and that the configured server user may edit it, then try again.',
                502,
                'append_failed',
            )

        monkeypatch.setattr(service, 'add_song', broken)
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'item_id': 'prov-c1'},
        )

        assert response.status_code == 502
        assert response.get_json() == {
            'error': (
                'The music server did not accept the song. Check that the playlist still exists '
                'and that the configured server user may edit it, then try again.'
            ),
            'code': 'append_failed',
        }

    def test_add_unsupported_server_error_is_passed_through(self, client, monkeypatch):
        def unsupported(playlist_id, item_id, server_id=None):
            raise ServiceError(
                'Playlist Suggestions only supports Navidrome, Jellyfin, Emby and Plex servers. '
                'Lyrion is not supported. Choose a supported server or add one in Settings > Servers.',
                400,
                'unsupported_server',
            )

        monkeypatch.setattr(service, 'add_song', unsupported)
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'item_id': 'prov-c1', 'server': 'srv-lyrion'},
        )

        assert response.status_code == 400
        assert response.get_json() == {
            'error': (
                'Playlist Suggestions only supports Navidrome, Jellyfin, Emby and Plex servers. '
                'Lyrion is not supported. Choose a supported server or add one in Settings > Servers.'
            ),
            'code': 'unsupported_server',
        }

    def test_add_unknown_server_returns_400(self, client, monkeypatch):
        monkeypatch.setattr(service, 'add_song', lambda *a, **k: pytest.fail('service must not run'))
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'item_id': 'prov-c1', 'server': 'bad'},
        )

        assert response.status_code == 400
        assert response.get_json()['code'] == 'unknown_server'

    def test_add_unexpected_error_is_generic_500(self, client, monkeypatch):
        def broken(playlist_id, item_id, server_id=None):
            raise RuntimeError('secret append trace')

        monkeypatch.setattr(service, 'add_song', broken)
        response = client.post(
            '/plugins/playlist_suggestions/api/add',
            json={'playlist_id': 'pl-1', 'item_id': 'prov-c1'},
        )

        assert response.status_code == 500
        payload = response.get_json()
        assert payload['code'] == 'internal_error'
        assert 'secret append trace' not in json.dumps(payload)

    def test_add_requires_post(self, client):
        response = client.get('/plugins/playlist_suggestions/api/add')
        assert response.status_code == 405


class TestStaticAssets:
    def test_stylesheet_and_script_are_served_from_the_blueprint(self, client):
        css = client.get('/plugins/playlist_suggestions/assets/playlist_suggestions.css')
        script = client.get('/plugins/playlist_suggestions/assets/playlist_suggestions.js')

        assert css.status_code == 200
        assert 'text/css' in css.headers['Content-Type']
        assert b'.psi-' in css.data
        assert script.status_code == 200
        assert 'javascript' in script.headers['Content-Type']
        assert b'AudioMuse-AI' in script.data

    def test_missing_asset_is_404(self, client):
        response = client.get('/plugins/playlist_suggestions/assets/does-not-exist.js')
        assert response.status_code == 404
