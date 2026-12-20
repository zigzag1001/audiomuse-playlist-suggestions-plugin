#!/usr/bin/env python3
# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Build the single-plugin catalog and install zip for this repository.

This repository is both the plugin source tree and its own AudioMuse-AI custom
catalog. The script packages the runtime files under
``plugins/playlist_suggestions`` into a reproducible zip in ``dist/`` and writes
the two manifests AudioMuse-AI reads when the repository is added under
Plugins > Repositories:

* ``plugin.json`` - the plugin manifest, with ``sourceUrl`` and md5 ``checksum``
  pointing at the zip over raw.githubusercontent.com.
* ``manifest.json`` - the catalog manifest, listing only this plugin and
  pointing at the raw ``plugin.json``.

Main Features:
* ``--base-url`` defaults to this repository's raw main branch; pass a different
  raw URL after forking or renaming, or a local ``http://<host>:<port>`` URL for
  offline testing.
* The zip is byte-for-byte reproducible for the same sources: fixed timestamps,
  sorted entries and fixed permissions, so the checksum only changes with code.
* Runtime files only: tests, dev tooling, manifests, screenshots and README are
  never included in the install zip.
"""

import argparse
import hashlib
import io
import json
import re
import sys
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = REPO_ROOT / 'plugins' / 'playlist_suggestions'
DIST_DIR = REPO_ROOT / 'dist'
MANIFEST_PATH = REPO_ROOT / 'manifest.json'
PLUGIN_MANIFEST_PATH = REPO_ROOT / 'plugin.json'

DEFAULT_BASE_URL = (
    'https://raw.githubusercontent.com/zigzag1001/audiomuse-playlist-suggestions-plugin/main'
)

PLUGIN_ID = 'playlist_suggestions'
RUNTIME_FILES = (
    '__init__.py',
    'service.py',
    'recommender.py',
    'templates/playlist_suggestions.html',
    'static/playlist_suggestions.css',
    'static/playlist_suggestions.js',
)

ZIP_DATE_TIME = (2026, 1, 1, 0, 0, 0)
_ID_RE = re.compile(r'^[a-z][a-z0-9_]{1,63}$')


def _version_key(value):
    parts = []
    for part in re.split(r'[.\-+]', str(value or '').strip().lstrip('vV')):
        match = re.match(r'\d+', part)
        parts.append(int(match.group()) if match else 0)
    return tuple(parts) or (0,)


def _normalize_base_url(base_url):
    cleaned = str(base_url or '').strip().rstrip('/')
    if not cleaned:
        raise ValueError('--base-url must not be empty')
    if not re.match(r'^https?://[^/\s]+', cleaned):
        raise ValueError('--base-url must start with http:// or https://')
    return cleaned


def _read_plugin_manifest():
    manifest = json.loads(PLUGIN_MANIFEST_PATH.read_text(encoding='utf-8'))
    plugin_id = manifest.get('id')
    if not isinstance(plugin_id, str) or not _ID_RE.match(plugin_id):
        raise ValueError(f'plugin.json has an invalid id: {plugin_id!r}')
    if plugin_id != PLUGIN_ID:
        raise ValueError(f'Expected plugin id {PLUGIN_ID!r}, found {plugin_id!r}')
    versions = manifest.get('versions')
    if not isinstance(versions, list) or not versions:
        raise ValueError('plugin.json must declare at least one version')
    latest = max(versions, key=lambda entry: _version_key(entry.get('version')))
    for required in ('version', 'min_core_version', 'changelog'):
        if not latest.get(required):
            raise ValueError(f'Latest version is missing {required}')
    return manifest, latest


def _package_bytes():
    missing = [name for name in RUNTIME_FILES if not (PLUGIN_DIR / name).is_file()]
    if missing:
        raise FileNotFoundError('Missing runtime plugin file(s): ' + ', '.join(missing))
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(RUNTIME_FILES):
            data = (PLUGIN_DIR / name).read_bytes()
            info = zipfile.ZipInfo(name, date_time=ZIP_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            info.create_system = 3
            archive.writestr(info, data)
    return buffer.getvalue()


def _write_json(path, payload):
    path.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + '\n',
        encoding='utf-8',
        newline='\n',
    )


def build(base_url=DEFAULT_BASE_URL):
    base = _normalize_base_url(base_url)
    manifest, latest = _read_plugin_manifest()
    version = str(latest['version'])
    zip_name = f'{PLUGIN_ID}-{version}.zip'
    package = _package_bytes()
    checksum = hashlib.md5(package, usedforsecurity=False).hexdigest()

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    zip_path = DIST_DIR / zip_name
    zip_path.write_bytes(package)

    source_url = f'{base}/dist/{zip_name}'
    for entry in manifest['versions']:
        if str(entry.get('version')) == version:
            entry['sourceUrl'] = source_url
            entry['checksum'] = checksum
    _write_json(PLUGIN_MANIFEST_PATH, manifest)

    catalog_manifest = {
        'plugins': [
            {
                'id': manifest['id'],
                'name': manifest.get('name', PLUGIN_ID),
                'author': manifest.get('author', ''),
                'description': manifest.get('description', ''),
                'pluginUrl': f'{base}/plugin.json',
            }
        ]
    }
    _write_json(MANIFEST_PATH, catalog_manifest)
    return {
        'zip': zip_path,
        'version': version,
        'checksum': checksum,
        'base_url': base,
        'manifest_url': f'{base}/manifest.json',
        'plugin_url': f'{base}/plugin.json',
        'source_url': source_url,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(
        description='Build the Playlist Suggestions install zip and single-plugin catalog manifests.'
    )
    parser.add_argument(
        '--base-url',
        default=DEFAULT_BASE_URL,
        help='Raw repository URL prefix used in manifest.json and plugin.json sourceUrl.',
    )
    args = parser.parse_args(argv)
    try:
        result = build(base_url=args.base_url)
    except (OSError, ValueError) as exc:
        print(f'Catalog build failed: {exc}', file=sys.stderr)
        return 1
    print(f"Built Playlist Suggestions {result['version']}")
    print(f"  zip:      {result['zip']} ({result['zip'].stat().st_size} bytes)")
    print(f"  md5:      {result['checksum']}")
    print(f"  manifest: {result['manifest_url']}")
    print(f"  plugin:   {result['plugin_url']}")
    print(f"  zip url:  {result['source_url']}")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
