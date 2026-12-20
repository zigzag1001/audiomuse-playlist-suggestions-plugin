# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Pytest bootstrap for the Playlist Suggestions unit tests.

The plugin lives in its own repository but runs inside a companion AudioMuse-AI
core checkout: loading it imports core modules (``plugin.api``,
``app_server_context``, ``tasks.mediaserver`` and ``config``) at import time.
This conftest makes the core checkout importable from the standalone repo
without importing the core's own test conftest.

Main Features:
* Resolves the core checkout from the ``AUDIOMUSE_CORE`` environment variable,
  defaulting to the sibling ``AudioMuse-AI`` directory next to this repository.
* Puts the core checkout first on ``sys.path`` so the tests work no matter what
  the current working directory is or how pytest was launched.
* Fails early with an actionable message when the resolved path does not look
  like an AudioMuse-AI core checkout.
"""

import os
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CORE_ROOT = REPO_ROOT.parent / 'AudioMuse-AI'

# Core entries the plugin needs at import time, relative to the core root. Only
# used to report a clear setup error before pytest hits a cryptic ImportError.
_REQUIRED_CORE_ENTRIES = (
    'config.py',
    'app_server_context.py',
    'plugin/api.py',
    'tasks/mediaserver',
)


def resolve_core_root():
    """Return the resolved AudioMuse-AI core checkout used by these tests."""
    configured = (os.environ.get('AUDIOMUSE_CORE') or '').strip()
    core_root = (Path(configured).expanduser() if configured else DEFAULT_CORE_ROOT).resolve()
    missing = [entry for entry in _REQUIRED_CORE_ENTRIES if not (core_root / entry).exists()]
    if missing:
        source = 'AUDIOMUSE_CORE' if configured else 'the default sibling checkout'
        raise pytest.UsageError(
            f'Playlist Suggestions unit tests need a companion AudioMuse-AI core checkout '
            f'(resolved from {source}: {core_root}), but it is missing: {", ".join(missing)}. '
            'Set AUDIOMUSE_CORE to the core checkout path or place AudioMuse-AI next to '
            'this repository.'
        )
    return core_root


def _prepend_sys_path(path):
    entry = str(path)
    sys.path[:] = [item for item in sys.path if item != entry]
    sys.path.insert(0, entry)


CORE_ROOT = resolve_core_root()
_prepend_sys_path(CORE_ROOT)
