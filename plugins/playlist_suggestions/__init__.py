# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Playlist Suggestions plugin for Navidrome: pick a playlist, hear demos, append fitting songs.

Main Features:
* Serves the plugin page and its JSON API under /plugins/playlist_suggestions/.
* Only supports Navidrome servers; playlists on Jellyfin, Emby, Plex or Lyrion
  are not listed and those servers are rejected with a clear error.
* Lists Navidrome playlists, blends a profile from the analysed songs already in
  the chosen playlist and returns ranked new songs with their average similarity
  to the rest of the playlist.
* Appends a clicked song to the end of that playlist through Navidrome's own
  playlist-update helper; repeated clicks are idempotent and existing songs are
  never rewritten or reordered.
* Passes the core demo and audio-piece URLs to the page, so a click plays the
  song's neural demo when available (or a labelled opening preview otherwise).
"""

import math

from flask import Blueprint, jsonify, render_template, request, url_for

import app_server_context

from plugin import api as plugin_api

from . import service
from .service import ServiceError

PLUGIN_ID = 'playlist_suggestions'
PLUGIN_NAME = 'Playlist Suggestions'

bp = Blueprint(
    PLUGIN_ID,
    __name__,
    template_folder='templates',
    static_folder='static',
    static_url_path='/assets',
)

logger = plugin_api.logger


def _resolve_server_id(data=None):
    try:
        return app_server_context.resolve_request_server_id(data)
    except ValueError as exc:
        raise ServiceError(
            str(exc) or 'The selected music server is not valid.', 400, 'unknown_server'
        ) from exc


def _error_response(exc):
    response = jsonify({'error': exc.message, 'code': exc.code})
    response.status_code = exc.status
    return response


def _unexpected(route_label, user_message):
    logger.exception('Playlist Suggestions: %s failed unexpectedly', route_label)
    return _error_response(ServiceError(user_message, 500, 'internal_error'))


def _audio_play_base():
    marker = '__ITEM_ID__'
    try:
        url = url_for('recording_search_bp.recording_search_play_api', item_id=marker)
    except Exception:
        return '/api/recording_search/play/'
    return url.split(marker, 1)[0] if marker in url else '/api/recording_search/play/'


def _demo_url():
    try:
        return url_for('demo_bp.demo_api')
    except Exception:
        return '/api/demo'


def _fallback_seconds():
    try:
        seconds = float(getattr(plugin_api.config, 'SONG_DEMO_SECONDS', 30))
    except (TypeError, ValueError):
        seconds = 30.0
    if not math.isfinite(seconds):
        seconds = 30.0
    return min(600.0, max(1.0, seconds))


def _page_servers():
    try:
        return service.server_options()
    except Exception:
        logger.exception(
            'Playlist Suggestions: could not read the configured music servers for the page'
        )
        return []


def _page_config(requested_server_id):
    servers = _page_servers()
    selected = None
    if requested_server_id:
        selected = next((item for item in servers if item['id'] == requested_server_id), None)
    if selected is None:
        selected = next((item for item in servers if item.get('is_default')), None)
    if selected is None and servers:
        selected = servers[0]
    return {
        'pluginBase': url_for('playlist_suggestions.home'),
        'playlistsUrl': url_for('playlist_suggestions.api_playlists'),
        'suggestionsUrl': url_for('playlist_suggestions.api_suggestions'),
        'addUrl': url_for('playlist_suggestions.api_add'),
        'audioPlayUrl': _audio_play_base(),
        'demoUrl': _demo_url(),
        'serverId': selected['id'] if selected else None,
        'serverName': selected['name'] if selected else 'your Navidrome server',
        'multiServer': len(servers) >= 2,
        'servers': servers,
        'neuralEnabled': bool(getattr(plugin_api.config, 'NEURAL_FINGERPRINT_ENABLED', False)),
        'fallbackSeconds': _fallback_seconds(),
        'defaultLimit': service.DEFAULT_LIMIT,
        'maxLimit': service.MAX_LIMIT,
    }


def _render_page(body):
    return plugin_api.render_page(body, title=None, active='plugins')


@bp.route('/')
def home():
    try:
        requested_server_id = _resolve_server_id()
    except ServiceError:
        requested_server_id = None
    psi_config = _page_config(requested_server_id)
    body = render_template('playlist_suggestions.html', psi_config=psi_config)
    return _render_page(body)


@bp.route('/api/playlists')
def api_playlists():
    try:
        server_id = _resolve_server_id()
        return jsonify(service.list_playlists(server_id=server_id))
    except ServiceError as exc:
        return _error_response(exc)
    except Exception:
        return _unexpected(
            'listing playlists',
            'Could not load playlists right now. Check the container logs, then try again.',
        )


@bp.route('/api/suggestions')
def api_suggestions():
    try:
        server_id = _resolve_server_id()
        playlist_id = request.args.get('playlist')
        if playlist_id is None:
            playlist_id = request.args.get('playlist_id')
        payload = service.suggest(playlist_id, limit=request.args.get('limit'), server_id=server_id)
        return jsonify(payload)
    except ServiceError as exc:
        return _error_response(exc)
    except Exception:
        return _unexpected(
            'building suggestions',
            'Could not build suggestions right now. Check the container logs, then try again.',
        )


@bp.route('/api/add', methods=['POST'])
def api_add():
    try:
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ServiceError(
                'Send a JSON object with playlist_id and item_id.', 400, 'invalid_request'
            )
        server_id = _resolve_server_id(data)
        payload = service.add_song(
            data.get('playlist_id'), data.get('item_id'), server_id=server_id
        )
        return jsonify(payload)
    except ServiceError as exc:
        return _error_response(exc)
    except Exception:
        return _unexpected(
            'adding a song to the playlist',
            'Could not add that song right now. Check the container logs, then try again.',
        )


def register(ctx):
    ctx.add_blueprint(bp)
    ctx.add_menu_item(PLUGIN_NAME, 'playlist_suggestions.home')
