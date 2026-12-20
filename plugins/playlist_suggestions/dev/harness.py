"""Dev preview / QA harness for the patchless Playlist Suggestions plugin.

Serves the REAL plugin code (blueprint, routes, service, recommender) on top of
the REAL page shell from a STOCK AudioMuse-AI checkout (plugin_page.html ->
includes/layout.html + style.css / menu.css / server_selector.js) on a local
port, with only the heavy backend edges replaced by in-memory fakes. The plugin
supports Navidrome, Jellyfin, Emby and Plex; Lyrion is not supported.

* plugin.api.list_servers / use_server       -> scenario servers + contextvar
* plugin.api.get_tracks_by_ids               -> mock catalogue rows
* plugin.api.get_db                          -> fake cursor serving embeddings
* tasks.mediaserver.get_all_playlists /
  get_playlist_track_ids                      -> in-memory playlists
* tasks.mediaserver.<type> append helpers    -> in-memory append, routed by
  provider type through the four backend module variables on ``service``:
  navidrome ``_add_to_playlist``, jellyfin ``_add_items_to_playlist``,
  emby ``_emby_user_id`` / ``_emby_headers_from_creds`` /
  ``_add_items_to_playlist``, plex ``_machine_identifier`` / ``_add_items``.
* tasks.mediaserver.registry.*               -> identity id translation
* tasks.ivf_manager                          -> no index neighbors (scan fallback)
* app_server_context.resolve_request_server_id -> scenario server resolution

The plugin only calls APIs that exist in stock AudioMuse-AI v3.8.4 (and v3.8.3):
plugin.api.render_page(body, title=None,
active='plugins'), plugin.api.list_servers/use_server/get_tracks_by_ids/get_db/
config, tasks.mediaserver.get_all_playlists/get_playlist_track_ids, the stock
Navidrome/Jellyfin/Emby/Plex backend modules and the stock page
templates/static assets.

Core routes the plugin page talks to are stubbed by the harness itself:
  POST /api/demo                         (timings, null, invalid, 503, 500)
  GET  /api/recording_search/play/<id>   (real playable 3 s WAV tone)

Harness control routes (not part of the plugin):
  GET  /__harness/health
  GET  /__harness/state
  GET/POST /__harness/scenario?name=...  (or JSON {"name": ...})
  POST /__harness/reset                  (reset playlists/logs, optional scenario)

Standalone repository layout:
* Plugin source is ALWAYS loaded from this repository's ``plugins/playlist_suggestions``
  (the ``audiomuse_plugins`` namespace package only points at ``<repo>/plugins``).
  The companion core's own ``plugins/`` folder is never searched.
* Core modules (``config``, ``plugin.api``, ``tasks``, ``app_server_context``) and the real
  core templates/static assets come from a companion AudioMuse-AI checkout. Its root is
  resolved from ``--core PATH``, then the ``AUDIOMUSE_CORE`` environment variable, then
  the sibling checkout ``<parent of this repo>/AudioMuse-AI``. A missing or incomplete
  core root is a clear startup error (``--help`` documents the lookup).

Run from the standalone plugin repo root:
  .qa-tools/venv/Scripts/python.exe plugins/playlist_suggestions/dev/harness.py --port 5177
Then open http://127.0.0.1:5177/plugins/playlist_suggestions/
"""

import argparse
import contextlib
import contextvars
import importlib
import io
import json
import logging
import math
import os
import struct
import sys
import threading
import time
import types
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
PLUGIN_DIR = HERE.parent
PLUGIN_REPO_ROOT = PLUGIN_DIR.parent.parent
PLUGIN_ID = 'playlist_suggestions'
PLUGIN_PREFIX = f'/plugins/{PLUGIN_ID}'
CORE_ENV_VAR = 'AUDIOMUSE_CORE'
DEFAULT_CORE_ROOT = PLUGIN_REPO_ROOT.parent / 'AudioMuse-AI'
# Entries that must exist under the companion AudioMuse-AI core root for the
# harness to import its modules and serve its real templates/static assets.
CORE_REQUIRED_PATHS = (
    'config.py',
    'plugin/api.py',
    'tasks',
    'templates/plugin_page.html',
    'static/style.css',
)

# Resolved by configure_runtime(); build_app()/main() fill it before any import.
CORE_ROOT = None


class CoreRootError(RuntimeError):
    """Raised when the companion AudioMuse-AI core checkout cannot be used."""


def resolve_core_root(override=None):
    """Resolve the companion AudioMuse-AI core root.

    Order: ``--core``/override, then ``AUDIOMUSE_CORE``, then the sibling checkout
    ``<parent of plugin repo>/AudioMuse-AI``. Returns ``(Path, source)`` and raises
    CoreRootError with actionable help when the root is missing or incomplete.
    """
    if override is not None and str(override).strip():
        raw = str(override).strip()
        source = '--core option'
    else:
        env_value = (os.environ.get(CORE_ENV_VAR) or '').strip()
        if env_value:
            raw = env_value
            source = f'{CORE_ENV_VAR} environment variable'
        else:
            raw = str(DEFAULT_CORE_ROOT)
            source = 'sibling default'
    core = Path(raw).expanduser().resolve()
    if not core.is_dir():
        raise CoreRootError(
            f'AudioMuse-AI core checkout not found at {core} (from {source}).\n'
            'The Playlist Suggestions harness loads the real core modules, templates and '
            'static files from a companion AudioMuse-AI checkout; only the plugin source '
            f'comes from this repository ({PLUGIN_REPO_ROOT}).\n'
            f'Set {CORE_ENV_VAR} (or pass --core) to the core checkout root - the folder '
            'containing config.py, plugin/api.py, tasks/, templates/ and static/ - or '
            f'place the checkout next to this repo at {DEFAULT_CORE_ROOT}.'
        )
    missing = [rel for rel in CORE_REQUIRED_PATHS if not (core / rel).exists()]
    if missing:
        raise CoreRootError(
            f'{core} (from {source}) does not look like an AudioMuse-AI core checkout: '
            f'missing {", ".join(missing)}.\n'
            f'Point {CORE_ENV_VAR} (or --core) at the root of the AudioMuse-AI core '
            f'checkout, or use the sibling checkout at {DEFAULT_CORE_ROOT}.'
        )
    return core, source


def configure_runtime(core_root):
    """Insert the standalone repo, core root and dev dir on sys.path."""
    global CORE_ROOT
    core_root = Path(core_root).resolve()
    # Plugin source is resolved through audiomuse_plugins.__path__ (this repo's
    # plugins/ only); the core root supplies config/plugin/tasks/templates/static.
    for entry in (str(HERE), str(core_root), str(PLUGIN_REPO_ROOT)):
        if entry not in sys.path:
            sys.path.insert(0, entry)
    CORE_ROOT = core_root
    return core_root

import numpy as np  # noqa: E402
from flask import Flask, Response, jsonify, request  # noqa: E402

import mock_data  # noqa: E402

APP_VERSION = '3.8.4-dev-harness'
DEMO_SECONDS = 30.0
AUDIO_CLIP_SECONDS = 3.0
AUDIO_RATE = 22050
FALLBACK_PERMISSION = ''

LOG = logging.getLogger('psi_harness')

_lock = threading.RLock()
_current_server = contextvars.ContextVar('psi_harness_server', default=None)

STATE = {
    'scenario': 'normal',
    'data': None,
    'playlists': {},
    'requests': [],
    'appends': [],
    'backend_calls': [],
    'demo_calls': [],
    'counters': {},
    'errors': [],
}


# ---------------------------------------------------------------------------
# State / scenario handling
# ---------------------------------------------------------------------------

def _default_server_id():
    data = STATE['data']
    for row in data['servers']:
        if row.get('is_default'):
            return row['server_id']
    return data['servers'][0]['server_id'] if data['servers'] else None


def _reset_state(scenario):
    data = mock_data.build_dataset(scenario)
    playlists = {}
    for server_id, entries in data['playlists'].items():
        playlists[server_id] = [
            {'id': item['id'], 'name': item['name'], 'track_ids': list(item['track_ids'])}
            for item in entries
        ]
    with _lock:
        STATE['scenario'] = scenario
        STATE['data'] = data
        STATE['playlists'] = playlists
        STATE['requests'] = []
        STATE['appends'] = []
        STATE['backend_calls'] = []
        STATE['demo_calls'] = []
        STATE['counters'] = {
            'demo': 0,
            'audio': 0,
            'suggestions': 0,
            'playlists': 0,
            'add': 0,
            'playlists_failures': 0,
            'suggestions_failures': 0,
        }
        STATE['errors'] = []


def _scenario():
    return STATE['scenario']


def _counter(name):
    with _lock:
        value = STATE['counters'].get(name, 0)
        STATE['counters'][name] = value + 1
        return value


# ---------------------------------------------------------------------------
# WAV generation (pure stdlib)
# ---------------------------------------------------------------------------

_wav_cache = {}


def _make_wav(seconds=AUDIO_CLIP_SECONDS, rate=AUDIO_RATE, frequency=440.0):
    key = (seconds, rate, frequency)
    if key in _wav_cache:
        return _wav_cache[key]
    frames = int(seconds * rate)
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        chunks = []
        fade = int(0.05 * rate)
        for index in range(frames):
            t = index / rate
            envelope = 1.0
            if index < fade:
                envelope = index / fade
            elif index > frames - fade:
                envelope = max(0.0, (frames - index) / fade)
            sample = 0.32 * math.sin(2 * math.pi * frequency * t)
            sample += 0.12 * math.sin(2 * math.pi * frequency * 1.5 * t)
            chunks.append(struct.pack('<h', int(max(-1.0, min(1.0, sample * envelope)) * 32767)))
        writer.writeframes(b''.join(chunks))
    payload = buffer.getvalue()
    _wav_cache[key] = payload
    return payload


# ---------------------------------------------------------------------------
# Fakes injected into the real modules
# ---------------------------------------------------------------------------

def _list_servers():
    return [dict(row) for row in STATE['data']['servers']]


@contextlib.contextmanager
def _use_server(server_id):
    token = _current_server.set(server_id)
    try:
        yield server_id
    finally:
        _current_server.reset(token)


def _bound_server():
    return _current_server.get() or _default_server_id()


def _find_playlist(server_id, playlist_id):
    for entry in STATE['playlists'].get(server_id, []):
        if entry['id'] == playlist_id:
            return entry
    return None


def _get_tracks_by_ids(item_ids):
    catalogue = STATE['data']['catalogue']
    rows = []
    for item_id in item_ids:
        row = catalogue.get(str(item_id))
        if row is None:
            continue
        copy = {key: row[key] for key in (
            'item_id', 'title', 'author', 'album', 'tempo', 'energy', 'key', 'scale'
        )}
        embedding = row.get('embedding')
        copy['embedding_vector'] = None if embedding is None else np.asarray(embedding, dtype=np.float32)
        rows.append(copy)
    return rows


class _FakeCursor:
    def __init__(self, server_id):
        self.server_id = server_id
        self._last_id = ''
        self._page_size = 2000
        self._rows = []

    def execute(self, sql, params=None):
        params = tuple(params or ())
        self._last_id = str(params[0]) if params else ''
        try:
            self._page_size = int(params[-1])
        except (TypeError, ValueError):
            self._page_size = 2000
        candidates = set(STATE['data']['candidates'].get(self.server_id, []))
        catalogue = STATE['data']['catalogue']
        rows = []
        for item_id in sorted(candidates):
            if item_id <= self._last_id:
                continue
            row = catalogue.get(item_id)
            if row is None or row.get('embedding') is None:
                continue
            blob = np.asarray(row['embedding'], dtype=np.float32).tobytes()
            rows.append((
                item_id, row['title'], row['author'], row['album'],
                row['tempo'], row['energy'], row['key'], row['scale'], blob,
            ))
        self._rows = rows[:self._page_size]

    def fetchall(self):
        return list(self._rows)

    def close(self):
        self._rows = []


class _FakeDb:
    def cursor(self):
        return _FakeCursor(_bound_server())


def _is_api(path, suffix):
    return request.path.endswith(suffix)


def _sleep_if_slow(seconds):
    if _scenario() == 'slow' and seconds > 0:
        time.sleep(seconds)


def _get_all_playlists():
    server_id = _bound_server()
    scenario = _scenario()
    if server_id == _default_server_id():
        if _is_api(request.path, '/api/playlists'):
            if scenario == 'playlists_error':
                raise RuntimeError('mock media server unreachable (playlists)')
            if scenario == 'playlists_error_once':
                with _lock:
                    count = STATE['counters'].get('playlists_failures', 0)
                    STATE['counters']['playlists_failures'] = count + 1
                if count == 0:
                    raise RuntimeError('mock media server unreachable (first playlists call)')
            _sleep_if_slow(0.7)
        elif _is_api(request.path, '/api/suggestions'):
            if scenario == 'suggestions_error':
                raise RuntimeError('mock media server unreachable (suggestions)')
            if scenario == 'suggestions_error_once':
                with _lock:
                    count = STATE['counters'].get('suggestions_failures', 0)
                    STATE['counters']['suggestions_failures'] = count + 1
                if count == 0:
                    raise RuntimeError('mock media server unreachable (first suggestions call)')
            if scenario == 'slow':
                with _lock:
                    count = STATE['counters'].get('suggestions', 0)
                    STATE['counters']['suggestions'] = count + 1
                time.sleep(1.5 if count == 0 else 0.35)
    with _lock:
        entries = STATE['playlists'].get(server_id, [])
        return [
            {'Id': entry['id'], 'Name': entry['name'], 'ChildCount': len(entry['track_ids'])}
            for entry in entries
        ]


def _get_playlist_track_ids(playlist_id):
    server_id = _bound_server()
    scenario = _scenario()
    with _lock:
        entry = _find_playlist(server_id, playlist_id)
        if entry is None:
            return []
        if scenario == 'add_already' and request.path.endswith('/api/add'):
            payload = request.get_json(silent=True) or {}
            target = str(payload.get('item_id') or '')
            if target and target not in entry['track_ids']:
                entry['track_ids'].append(target)
        return list(entry['track_ids'])


# Stock AudioMuse-AI has no public playlist-append API. The plugin appends
# through each stock provider backend's private helper (see service.py); the
# stubs below mirror those helper signatures and their truthy/falsy return
# values. Every successful or attempted provider append is recorded in
# STATE['appends'] as {server, playlist_id, item_ids} and, with the provider
# backend that handled it, in STATE['backend_calls'].
def _append_via_backend(backend, playlist_id, item_ids):
    server_id = _bound_server()
    scenario = _scenario()
    with _lock:
        STATE['backend_calls'].append({
            'backend': backend,
            'playlist_id': playlist_id,
            'item_ids': list(item_ids),
        })
        STATE['appends'].append({
            'server': server_id,
            'playlist_id': playlist_id,
            'item_ids': list(item_ids),
        })
    if scenario == 'add_error':
        raise RuntimeError('mock media-server rejected the append')
    if scenario == 'slow':
        time.sleep(0.9)
    with _lock:
        entry = _find_playlist(server_id, playlist_id)
        if entry is None:
            return False
        for item_id in item_ids:
            if item_id not in entry['track_ids']:
                entry['track_ids'].append(item_id)
    return True


def _navidrome_add_to_playlist(playlist_id, item_ids, user_creds=None):
    return _append_via_backend('navidrome', playlist_id, item_ids)


def _jellyfin_add_items_to_playlist(playlist_id, item_ids):
    return _append_via_backend('jellyfin', playlist_id, item_ids)


def _emby_user_id(user_creds=None):
    return 'mock-emby-user'


def _emby_headers_from_creds(user_creds=None):
    return {'X-Emby-Token': 'mock-emby-token'}


def _emby_add_items_to_playlist(playlist_id, item_ids, user_id, headers):
    if not user_id or not (headers or {}).get('X-Emby-Token'):
        return False
    return _append_via_backend('emby', playlist_id, item_ids)


def _plex_machine_identifier(user_creds=None):
    return 'mock-plex-machine-id'


def _plex_add_items(playlist_id, item_ids, machine_id, user_creds=None):
    if not machine_id:
        return False
    return _append_via_backend('plex', playlist_id, item_ids)


class _RegistryStub:
    @staticmethod
    def canonical_input_ids(ids, target_server_id=None):
        catalogue = STATE['data']['catalogue']
        return {str(item): str(item) for item in ids if str(item) in catalogue}

    @staticmethod
    def translate_ids(ids, target_server_id=None):
        server_id = target_server_id or _default_server_id()
        allowed = set(STATE['data']['candidates'].get(server_id, []))
        catalogue = STATE['data']['catalogue']
        for entry in STATE['playlists'].get(server_id, []):
            allowed.update(entry['track_ids'])
        return {str(item): str(item) for item in ids if str(item) in catalogue and str(item) in allowed}

    @staticmethod
    def availability_sql(alias='s'):
        return '1=1'


class _MediaServerStub:
    get_all_playlists = staticmethod(_get_all_playlists)
    get_playlist_track_ids = staticmethod(_get_playlist_track_ids)


class _NavidromeStub:
    """Stands in for ``tasks.mediaserver.navidrome``: the real module is imported
    first, then the harness overrides ``service.navidrome_backend``."""

    _add_to_playlist = staticmethod(_navidrome_add_to_playlist)


class _JellyfinStub:
    """Stands in for ``tasks.mediaserver.jellyfin`` on ``service.jellyfin_backend``."""

    _add_items_to_playlist = staticmethod(_jellyfin_add_items_to_playlist)


class _EmbyStub:
    """Stands in for ``tasks.mediaserver.emby`` on ``service.emby_backend``;
    exposes the credential helpers the stock service adapter expects."""

    _emby_user_id = staticmethod(_emby_user_id)
    _emby_headers_from_creds = staticmethod(_emby_headers_from_creds)
    _add_items_to_playlist = staticmethod(_emby_add_items_to_playlist)


class _PlexStub:
    """Stands in for ``tasks.mediaserver.plex`` on ``service.plex_backend``;
    exposes the stable machine identifier plus the append helper."""

    _machine_identifier = staticmethod(_plex_machine_identifier)
    _add_items = staticmethod(_plex_add_items)


class _ServerContextStub:
    @staticmethod
    def resolve_request_server_id(data=None):
        if isinstance(data, dict):
            raw = data.get('server')
        else:
            raw = request.args.get('server')
        rows = _list_servers()
        if raw is None or str(raw).strip() == '':
            return _default_server_id()
        wanted = str(raw).strip()
        for row in rows:
            if row['server_id'] == wanted or row['name'].casefold() == wanted.casefold():
                return row['server_id']
        raise ValueError('Unknown music server selection.')


# ---------------------------------------------------------------------------
# Import the REAL plugin + core modules, then inject fakes
# ---------------------------------------------------------------------------

def load_real_plugin():
    if CORE_ROOT is None:
        configure_runtime(resolve_core_root()[0])
    logging.disable(logging.CRITICAL)
    try:
        import config as core_config
        import plugin.api as plugin_api
        import tasks
    finally:
        logging.disable(logging.NOTSET)

    ivf_stub = types.ModuleType('tasks.ivf_manager')

    def _no_index_neighbors(centroid, n=80, eliminate_duplicates=True):
        return []

    ivf_stub.find_nearest_neighbors_by_vector = _no_index_neighbors
    sys.modules['tasks.ivf_manager'] = ivf_stub
    tasks.ivf_manager = ivf_stub

    package = types.ModuleType('audiomuse_plugins')
    # Standalone repo only: never search the core checkout's old plugins/ folder.
    package.__path__ = [str(PLUGIN_REPO_ROOT / 'plugins')]
    package.__package__ = 'audiomuse_plugins'
    sys.modules['audiomuse_plugins'] = package

    mod = importlib.import_module(f'audiomuse_plugins.{PLUGIN_ID}')
    mod_file = Path(mod.__file__).resolve()
    if PLUGIN_DIR.resolve() not in mod_file.parents:
        raise RuntimeError(
            f'Playlist Suggestions plugin loaded from {mod_file}, expected plugin source '
            f'under {PLUGIN_DIR} in the standalone repository. Refusing to run against '
            'core-owned plugin code.'
        )
    core_config_file = Path(core_config.__file__).resolve()
    if CORE_ROOT not in core_config_file.parents:
        raise RuntimeError(
            f'core config loaded from {core_config_file}, expected it under the core root '
            f'{CORE_ROOT}'
        )
    service = mod.service

    plugin_api.list_servers = _list_servers
    plugin_api.use_server = _use_server
    plugin_api.get_tracks_by_ids = _get_tracks_by_ids
    plugin_api.get_db = lambda: _FakeDb()

    service.mediaserver = _MediaServerStub()
    # The real stock tasks.mediaserver.{navidrome,jellyfin,emby,plex} modules
    # were imported by service at import time (a missing one is None on service);
    # replace every append backend it routes to with an in-memory stub.
    service.navidrome_backend = _NavidromeStub()
    service.jellyfin_backend = _JellyfinStub()
    service.emby_backend = _EmbyStub()
    service.plex_backend = _PlexStub()
    service.registry = _RegistryStub()
    mod.app_server_context = _ServerContextStub()

    core_config.SONG_DEMO_SECONDS = DEMO_SECONDS
    return mod, plugin_api, core_config


# ---------------------------------------------------------------------------
# Flask app
# ---------------------------------------------------------------------------

def build_app(core_root=None):
    if core_root is None:
        core_root = resolve_core_root()[0]
    core_root = configure_runtime(core_root)
    mod, plugin_api, core_config = load_real_plugin()

    app = Flask(
        __name__,
        template_folder=str(core_root / 'templates'),
        static_folder=str(core_root / 'static'),
        static_url_path='/static',
    )
    app.config['PROPAGATE_EXCEPTIONS'] = False
    app.json.sort_keys = False

    # Routes that the real sidebar/layout links to. The harness only needs
    # url_for() to resolve them so the real layout renders; nothing links there.
    sidebar_endpoints = {
        'dashboard_bp.dashboard_page': '/__stub/dashboard',
        'index': '/__stub/analysis',
        'chat_bp.chat_home': '/__stub/chat',
        'ivf_bp.similarity_page': '/__stub/similarity',
        'artist_similarity_bp.artist_similarity_page': '/__stub/artist-similarity',
        'album_creation_bp.album_creation_page': '/__stub/album-creation',
        'path_bp.path_page': '/__stub/path',
        'alchemy_bp.alchemy_page': '/__stub/alchemy',
        'clap_search_bp.clap_search_page': '/__stub/clap-search',
        'lyrics_search_bp.lyrics_search_page': '/__stub/lyrics-search',
        'recording_search_bp.recording_search_page': '/__stub/recording-search',
        'map_bp.map_ui': '/__stub/map',
        'sonic_fingerprint_bp.sonic_fingerprint_page': '/__stub/sonic-fingerprint',
        'hyperbolic_bp.hyperbolic_page': '/__stub/hyperbolic',
        'analysis_bp.cleaning_page': '/__stub/cleaning',
        'cron_bp.cron_page': '/__stub/cron',
        'backup_bp.backup_page': '/__stub/backup',
        'migration_bp.provider_migration_page': '/__stub/provider-migration',
        'setup_page': '/__stub/setup',
        'users_bp.users_page': '/__stub/users',
        'plugins_bp.plugins_page': '/__stub/manage-plugins',
    }

    def _stub_view(**kwargs):
        return 'harness stub page: ' + request.path

    for endpoint, path in sidebar_endpoints.items():
        app.add_url_rule(path, endpoint=endpoint, view_func=_stub_view)

    # Register the real plugin blueprint through the real register(ctx).
    ctx = types.SimpleNamespace()
    captured = {}
    ctx.add_blueprint = lambda blueprint: captured.setdefault('blueprint', blueprint)
    ctx.add_menu_item = lambda label, endpoint, admin_only=False: captured.setdefault(
        'menu_items', []
    ).append({'label': label, 'endpoint': endpoint, 'admin_only': bool(admin_only)})
    mod.register(ctx)
    blueprint = captured.get('blueprint')
    if blueprint is None:
        raise RuntimeError('real plugin register(ctx) did not add a blueprint')
    app.register_blueprint(blueprint, url_prefix=PLUGIN_PREFIX)
    menu_items = captured.get('menu_items', [])

    # Make the plugin static endpoint resolvable even if the blueprint was not
    # registered (not expected): nothing to do when it is registered.

    @app.context_processor
    def inject_layout_context():
        try:
            servers = _list_servers()
        except Exception:
            servers = []
        nav = {
            'multi_server_enabled': len(servers) >= 2,
            'default_id': _default_server_id(),
            'servers': [
                {'server_id': row['server_id'], 'name': row['name'], 'is_default': bool(row.get('is_default'))}
                for row in servers
            ],
        }
        resolved_menu = []
        for item in menu_items:
            try:
                from flask import url_for
                resolved_menu.append({**item, 'url': url_for(item['endpoint'])})
            except Exception:
                continue
        return dict(
            app_version=getattr(core_config, 'APP_VERSION', APP_VERSION),
            clap_enabled=True,
            lyrics_enabled=True,
            neural_enabled=_scenario() != 'neural_off',
            vocal_filter_enabled=False,
            vocal_filter_default='mixed',
            auth_enabled=False,
            setup_saved=True,
            is_admin=True,
            current_user='admin',
            plugin_menu_items=resolved_menu,
            nav_music_servers=nav,
            search_page_size=25,
            search_min_chars=2,
            song_player=None,
        )

    # ---- request log ---------------------------------------------------
    @app.before_request
    def _record_request():
        path = request.path
        if path.startswith('/__harness/') or path.startswith('/static/') or path.startswith('/__stub/'):
            return None
        if path.startswith(PLUGIN_PREFIX + '/assets/'):
            return None
        body = None
        if request.method in ('POST', 'PUT', 'PATCH'):
            body = request.get_json(silent=True)
        entry = {
            'method': request.method,
            'path': path,
            'query': dict(request.args),
            'json': body,
            'at': time.time(),
        }
        with _lock:
            STATE['requests'].append(entry)
        return None

    @app.after_request
    def _no_store(response):
        if request.path.startswith('/api/') or request.path.startswith(PLUGIN_PREFIX + '/api/'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    # ---- core stubs -----------------------------------------------------
    @app.route('/api/demo', methods=['POST'])
    def demo_api():
        scenario = _scenario()
        call_index = _counter('demo')
        payload = request.get_json(silent=True) or {}
        item_ids = payload.get('item_ids') if isinstance(payload.get('item_ids'), list) else []
        sent = [str(raw) for raw in item_ids if raw is not None and str(raw) != '']
        with _lock:
            STATE['demo_calls'].append({
                'item_ids': sent,
                'server': payload.get('server'),
                'raw': payload,
                'scenario': scenario,
            })
        if scenario == 'slow':
            time.sleep(1.2 if call_index == 0 else 0.35)
        if scenario == 'neural_off':
            return jsonify({
                'error': 'Neural fingerprint is disabled (NEURAL_FINGERPRINT_ENABLED=false).',
                'error_code': 1010,
                'results': [],
            }), 503
        if scenario == 'demo_error':
            return jsonify({'error': 'Mock demo lookup failure.', 'results': []}), 500
        data = STATE['data']
        results = []
        for item_id in sent:
            if item_id in data['demo_null']:
                results.append({
                    'item_id': item_id,
                    'start_seconds': None,
                    'end_seconds': None,
                    'duration_seconds': None,
                })
            elif item_id in data['demo_invalid']:
                results.append({
                    'item_id': item_id,
                    'start_seconds': 12.0,
                    'end_seconds': 5.0,
                    'duration_seconds': 180.0,
                })
            else:
                start = 42.0
                results.append({
                    'item_id': item_id,
                    'start_seconds': start,
                    'end_seconds': start + DEMO_SECONDS,
                    'duration_seconds': 236.0,
                })
        return jsonify({'seconds': DEMO_SECONDS, 'results': results, 'count': len(results)})

    @app.route('/api/recording_search/play/<path:item_id>', methods=['GET'])
    def audio_play(item_id):
        scenario = _scenario()
        _counter('audio')
        raw_start = request.args.get('start')
        raw_seconds = request.args.get('seconds')
        if scenario == 'slow':
            time.sleep(0.35)
        if scenario == 'audio_error':
            return jsonify({'error': 'Mock audio stream unavailable.'}), 500
        if (raw_start is None) != (raw_seconds is None):
            return jsonify({'error': 'Give start and seconds together, or neither.'}), 400
        if raw_start is not None:
            try:
                start = float(raw_start)
                seconds = float(raw_seconds)
            except (TypeError, ValueError):
                return jsonify({'error': 'start and seconds must be numbers.'}), 400
            if not (math.isfinite(start) and math.isfinite(seconds) and start >= 0 and 0 < seconds <= 600):
                return jsonify({'error': 'start and seconds out of range.'}), 400
        wav = _make_wav()
        response = Response(wav, mimetype='audio/wav')
        response.headers['Content-Length'] = str(len(wav))
        response.headers['Cache-Control'] = 'no-store'
        response.headers['Accept-Ranges'] = 'none'
        return response

    @app.route('/api/servers', methods=['GET'])
    def servers_api():
        servers = _list_servers()
        return jsonify({
            'multi_server_enabled': len(servers) >= 2,
            'default_id': _default_server_id(),
            'servers': [
                {'server_id': row['server_id'], 'name': row['name'], 'is_default': bool(row.get('is_default'))}
                for row in servers
            ],
        })

    # ---- harness control ------------------------------------------------
    @app.route('/__harness/health', methods=['GET'])
    def harness_health():
        return jsonify({
            'ok': True,
            'real_plugin': True,
            'plugin_repo_root': str(PLUGIN_REPO_ROOT),
            'plugin_root': str(PLUGIN_DIR),
            'plugin_file': str(Path(mod.__file__).resolve()),
            'core_root': str(CORE_ROOT),
            'scenario': _scenario(),
            'servers': [row['server_id'] for row in STATE['data']['servers']],
            'playlists': {sid: [p['id'] for p in entries] for sid, entries in STATE['playlists'].items()},
            'scenarios': sorted(mock_data.SCENARIOS),
        })

    @app.route('/__harness/state', methods=['GET'])
    def harness_state():
        with _lock:
            return jsonify({
                'scenario': STATE['scenario'],
                'servers': STATE['data']['servers'],
                'playlists': STATE['playlists'],
                'requests': STATE['requests'],
                'appends': STATE['appends'],
                'backend_calls': STATE['backend_calls'],
                'demo_calls': STATE['demo_calls'],
                'counters': STATE['counters'],
                'errors': STATE['errors'],
            })

    @app.route('/__harness/scenario', methods=['GET', 'POST'])
    def harness_scenario():
        if request.method == 'POST':
            payload = request.get_json(silent=True) or {}
            name = payload.get('name') or request.args.get('name')
        else:
            name = request.args.get('name')
        if name:
            if name not in mock_data.SCENARIOS:
                return jsonify({'ok': False, 'error': f'unknown scenario {name!r}', 'scenarios': sorted(mock_data.SCENARIOS)}), 400
            _reset_state(name)
        return jsonify({'ok': True, 'scenario': _scenario(), 'scenarios': sorted(mock_data.SCENARIOS)})

    @app.route('/__harness/reset', methods=['POST', 'GET'])
    def harness_reset():
        payload = request.get_json(silent=True) or {}
        name = payload.get('scenario') or request.args.get('scenario') or 'normal'
        if name not in mock_data.SCENARIOS:
            return jsonify({'ok': False, 'error': f'unknown scenario {name!r}'}), 400
        _reset_state(name)
        return jsonify({'ok': True, 'scenario': _scenario()})

    @app.route('/__harness/errors', methods=['POST'])
    def harness_errors():
        payload = request.get_json(silent=True) or {}
        with _lock:
            STATE['errors'].append(payload)
        return jsonify({'ok': True})

    _reset_state('normal')
    return app


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=(
            'Playlist Suggestions dev harness: serves the real plugin from this standalone '
            'repository on top of the real AudioMuse-AI core page shell.'
        ),
        epilog=(
            'Core root detection (modules, templates and static assets):\n'
            f'  1. --core PATH\n'
            f'  2. {CORE_ENV_VAR} environment variable\n'
            f'  3. sibling checkout {DEFAULT_CORE_ROOT} (default)\n'
            '\n'
            f'Plugin source is always loaded from {PLUGIN_DIR}\n'
            '(the audiomuse_plugins namespace points only at this repository\'s plugins/); '
            'the core checkout\'s own plugins/ folder is never searched.\n'
            f'A missing or incomplete core checkout stops startup with an error naming the '
            f'missing files and how to set {CORE_ENV_VAR}.'
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=int(os.environ.get('PSI_HARNESS_PORT', '5177')))
    parser.add_argument('--scenario', default=os.environ.get('PSI_SCENARIO', 'normal'))
    parser.add_argument(
        '--core',
        default=None,
        metavar='PATH',
        help=(
            'AudioMuse-AI core checkout root (overrides AUDIOMUSE_CORE; default: sibling '
            f'checkout {DEFAULT_CORE_ROOT})'
        ),
    )
    parser.add_argument('--verbose', action='store_true')
    args = parser.parse_args(argv)

    if args.scenario not in mock_data.SCENARIOS:
        parser.error(f'unknown scenario {args.scenario!r}')

    try:
        core_root, core_source = resolve_core_root(args.core)
    except CoreRootError as exc:
        parser.error(str(exc))
    configure_runtime(core_root)

    app = build_app(core_root)
    _reset_state(args.scenario)

    logging.basicConfig(level=logging.INFO if args.verbose else logging.WARNING)
    logging.getLogger('werkzeug').setLevel(logging.INFO if args.verbose else logging.WARNING)

    mod = sys.modules[f'audiomuse_plugins.{PLUGIN_ID}']
    print(f'[psi-harness] plugin repo: {PLUGIN_REPO_ROOT}')
    print(f'[psi-harness] plugin source: {Path(mod.__file__).resolve()}')
    print(f'[psi-harness] core root: {core_root} (from {core_source})')
    print(f'[psi-harness] core templates: {core_root / "templates"}')
    print(f'[psi-harness] core static: {core_root / "static"}')
    print(f'[psi-harness] real plugin loaded: audiomuse_plugins.{PLUGIN_ID}')
    print(
        '[psi-harness] tasks stubs: mediaserver.get_all_playlists/get_playlist_track_ids; '
        'append backends via service.*_backend: navidrome._add_to_playlist, '
        'jellyfin._add_items_to_playlist, emby._add_items_to_playlist '
        '(+ _emby_user_id/_emby_headers_from_creds), '
        'plex._add_items (+ _machine_identifier); '
        'mediaserver.registry.{canonical_input_ids,translate_ids,availability_sql}; '
        'ivf_manager.find_nearest_neighbors_by_vector'
    )
    print(f'[psi-harness] scenario: {_scenario()}')
    print(f'[psi-harness] page: http://{args.host}:{args.port}{PLUGIN_PREFIX}/')
    sys.stdout.flush()
    app.run(host=args.host, port=args.port, threaded=True, debug=False, use_reloader=False)


if __name__ == '__main__':
    main()
