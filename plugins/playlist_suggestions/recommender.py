# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Pure numeric recommender for the Playlist Suggestions plugin.

Builds a taste profile from the analyzed songs of a playlist and ranks
candidate songs by how close they sit to that profile. The module depends
only on the Python standard library and numpy so plugin service code can
import it without Flask, a database, a network client or any core module.

Main Features:
* ``normalize_vector`` turns raw embeddings into safe float32 unit vectors.
* ``build_profile`` derives the unit centroid, the usable seed ids and the
  matrix of usable unit seed vectors from playlist seed rows.
* ``candidate_fit`` scores one candidate by its actual mean pairwise cosine
  similarity to every usable seed vector of a profile.
* ``rank_candidates`` applies exclusion, structural duplicate, per-artist
  cap and limit rules and returns JSON-ready suggestion dicts.
* ``signature_for_row`` and ``build_playlist_signatures`` expose the
  title-plus-author structural duplicate key used for playlist exclusion.
"""

from collections.abc import Mapping

import numpy as np

_ZERO_CENTROID_EPS = 1e-6


def _native_scalar(value):
    """Return a JSON-friendly Python scalar for numpy scalars, else the value."""
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, np.ndarray) and value.ndim == 0:
        return value.item()
    return value


def _normalize_text(value):
    """Lowercase text and collapse every whitespace run to one space."""
    if value is None:
        return ''
    if not isinstance(value, str):
        value = str(_native_scalar(value))
    return ' '.join(value.strip().lower().split())


def _text_sort_key(value):
    """Return a deterministic ascending string key for title or author."""
    if value is None:
        return ''
    if isinstance(value, str):
        return value
    return str(_native_scalar(value))


def _item_id_sort_key(value):
    """Return a deterministic mixed-type ascending key for an item id."""
    value = _native_scalar(value)
    if value is None:
        return (0, 0.0, '')
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return (1, value, '')
    if isinstance(value, str):
        return (2, 0.0, value)
    return (3, 0.0, str(value))


def _profile_seed_vectors(profile):
    """Return a validated profile seed matrix, or None when it is unusable."""
    if not isinstance(profile, Mapping):
        return None
    raw_seed_vectors = profile.get('seed_vectors')
    if raw_seed_vectors is None:
        return None
    try:
        seed_vectors = np.asarray(raw_seed_vectors, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if seed_vectors.ndim != 2 or seed_vectors.shape[0] == 0 or seed_vectors.shape[1] == 0:
        return None
    if not bool(np.all(np.isfinite(seed_vectors))):
        return None
    dimension = profile.get('dimension')
    if dimension is not None:
        try:
            dimension_int = int(dimension)
        except (TypeError, ValueError):
            return None
        if dimension_int != int(seed_vectors.shape[1]):
            return None
    return seed_vectors


def normalize_vector(values):
    """Return ``values`` as a 1-D float32 unit vector, or None if unusable.

    A vector is unusable when it is None, empty, not one-dimensional, cannot
    be converted to float32, contains a NaN or infinity, or has zero norm.
    The norm and division are evaluated in float64 so very small and very
    large finite float32 vectors still normalize accurately before the unit
    vector is cast back to float32. The input is never modified.

    Args:
        values: Array-like embedding, typically a list or numpy array.

    Returns:
        A new 1-D float32 numpy array with unit L2 norm, or None.
    """
    if values is None:
        return None
    with np.errstate(over='ignore', under='ignore', invalid='ignore'):
        try:
            array = np.asarray(values, dtype=np.float32)
        except (TypeError, ValueError):
            return None
        if array.ndim != 1 or array.size == 0:
            return None
        if not bool(np.all(np.isfinite(array))):
            return None
        vector = array.astype(np.float64)
        norm = float(np.linalg.norm(vector))
        if not np.isfinite(norm) or norm <= 0.0:
            return None
        unit = (vector / norm).astype(np.float32)
    if not bool(np.all(np.isfinite(unit))):
        return None
    return unit


def build_profile(seed_rows):
    """Build the playlist taste profile from seed rows.

    Each seed row is a mapping with ``item_id`` and ``embedding_vector`` (a
    numpy array, list or None). A row is usable only when its embedding is a
    valid ``normalize_vector`` result; unusable rows are ignored. Rows with a
    missing ``item_id``, repeated ids already accepted and vectors whose
    dimension differs from the first accepted seed are ignored as well. The
    first usable occurrence of an item id wins.

    The centroid is the normalized mean of the usable unit seed vectors,
    computed in float64 and returned as a float32 unit vector. When the mean
    vector norm is at or below ``_ZERO_CENTROID_EPS`` (for example with
    cancelling seeds such as ``[1, 0]`` and ``[-1, 0]``) the centroid is
    None, while the usable seed vectors are still reported.

    Args:
        seed_rows: Iterable of seed row dicts, or None.

    Returns:
        A dict with keys:
        * ``centroid``: unit float32 ndarray of shape ``(dimension,)``, or None.
        * ``seed_ids``: list of accepted item ids in first-seen order.
        * ``dimension``: embedding dimension as int, or None.
        * ``seed_count``: number of accepted seeds as int.
        * ``seed_vectors``: float32 ndarray of shape
          ``(seed_count, dimension)`` whose rows are the accepted unit seed
          vectors in ``seed_ids`` order; shape ``(0, 0)`` when no seed is
          usable. Ranking uses these rows to compute the true mean pairwise
          cosine without relying on the normalized centroid.
    """
    seed_ids = []
    unit_vectors = []
    seen_ids = set()
    dimension = None
    if seed_rows is not None:
        for row in seed_rows:
            if not isinstance(row, Mapping):
                continue
            raw_item_id = row.get('item_id')
            if raw_item_id is None:
                continue
            unit = normalize_vector(row.get('embedding_vector'))
            if unit is None:
                continue
            item_id = _native_scalar(raw_item_id)
            try:
                if item_id in seen_ids:
                    continue
            except TypeError:
                continue
            if dimension is None:
                dimension = int(unit.shape[0])
            elif unit.shape[0] != dimension:
                continue
            seen_ids.add(item_id)
            seed_ids.append(item_id)
            unit_vectors.append(unit)
    if not unit_vectors:
        return {
            'centroid': None,
            'seed_ids': [],
            'dimension': None,
            'seed_count': 0,
            'seed_vectors': np.zeros((0, 0), dtype=np.float32),
        }
    seed_vectors = np.stack(unit_vectors).astype(np.float32, copy=False)
    mean_vector = seed_vectors.astype(np.float64).mean(axis=0)
    mean_norm = float(np.linalg.norm(mean_vector))
    centroid = None
    if np.isfinite(mean_norm) and mean_norm > _ZERO_CENTROID_EPS:
        with np.errstate(over='ignore', under='ignore', invalid='ignore'):
            candidate_centroid = (mean_vector / mean_norm).astype(np.float32)
        if bool(np.all(np.isfinite(candidate_centroid))):
            centroid = candidate_centroid
    return {
        'centroid': centroid,
        'seed_ids': seed_ids,
        'dimension': dimension,
        'seed_count': len(seed_ids),
        'seed_vectors': seed_vectors,
    }


def candidate_fit(values, profile):
    """Return a candidate's fit to a profile, or None when it is unusable.

    Fit is the actual mean pairwise cosine similarity between the candidate
    unit vector and every usable seed unit vector of the profile::

        fit = clip(mean(candidate_unit @ seed_vectors.T), -1, 1)

    Pairwise dot products are evaluated in float32 against the stored unit
    seed vectors and averaged in float64. This value is also the candidate
    unit vector dotted with the unnormalized mean of the seed unit vectors.
    It is not numerically equal to the dot product with the normalized
    centroid; the centroid dot is the mean pairwise cosine divided by the
    norm of the seed mean vector. Both order candidates identically because
    that positive scale factor is shared by every candidate; the profile
    centroid is only used for candidate retrieval.

    Args:
        values: Raw candidate embedding, array-like.
        profile: Profile dict returned by ``build_profile``.

    Returns:
        A Python float clipped to [-1.0, 1.0], or None when the candidate
        vector is invalid, the profile has no usable seed vectors, the
        profile dimension disagrees with its seed matrix, or the candidate
        dimension does not match the profile.
    """
    unit = normalize_vector(values)
    if unit is None:
        return None
    seed_vectors = _profile_seed_vectors(profile)
    if seed_vectors is None:
        return None
    if int(unit.shape[0]) != int(seed_vectors.shape[1]):
        return None
    dots = seed_vectors @ unit
    mean_fit = float(np.mean(dots, dtype=np.float64))
    if not np.isfinite(mean_fit):
        return None
    return float(min(1.0, max(-1.0, mean_fit)))


def signature_for_row(row):
    """Return the structural duplicate signature of a row as (title, author).

    Title and author are stripped, lowercased and whitespace-collapsed so
    casing and spacing differences do not hide a duplicate. None, absent keys
    and non-mapping rows normalize to empty strings, so the signature is
    always a pair of strings and is safe to hash, store in sets and compare.

    Args:
        row: Mapping with optional ``title`` and ``author`` keys.

    Returns:
        Tuple of two normalized strings: ``(title, author)``.
    """
    if not isinstance(row, Mapping):
        return ('', '')
    return (
        _normalize_text(row.get('title')),
        _normalize_text(row.get('author')),
    )


def build_playlist_signatures(seed_rows):
    """Return structural signatures for every row of a playlist.

    Accepts the same row dicts as ``build_profile`` but ignores embeddings,
    so service code can pass all playlist rows, including tracks that were
    never analyzed. Rows with missing title and author contribute the empty
    signature ``('', '')``.

    Args:
        seed_rows: Iterable of row dicts, or None.

    Returns:
        Set of ``(title, author)`` tuples produced by ``signature_for_row``.
    """
    if seed_rows is None:
        return set()
    return {signature_for_row(row) for row in seed_rows}


def rank_candidates(
    candidate_rows,
    profile,
    limit,
    excluded_ids=None,
    excluded_signatures=None,
    max_per_artist=3,
):
    """Rank candidate rows by actual mean cosine fit and return suggestions.

    Each candidate is scored with ``candidate_fit``, which is the actual
    mean pairwise cosine similarity to the profile's usable unit seed
    vectors, clipped to [-1, 1]. Candidates are skipped when their item id is
    missing, their id is in ``excluded_ids``, their structural signature is
    in ``excluded_signatures``, or their embedding is invalid or has a
    different dimension than the profile.

    Surviving candidates are ordered by unrounded fit descending, then by
    raw title, raw author and item id ascending for determinism (None title
    or author sorts as an empty string; numeric item ids sort numerically
    and string item ids lexicographically). The list is then walked in that
    order while picking at most ``limit`` rows: a candidate is skipped when
    its normalized title-plus-author signature was already picked, or when
    its normalized author already has ``max_per_artist`` picks in the
    result. ``max_per_artist`` None or <= 0 disables the artist cap. Missing
    or blank authors normalize to the empty artist name and share one cap
    bucket.

    Args:
        candidate_rows: Iterable of candidate row dicts with ``item_id``,
            ``title``, ``author``, ``album``, ``tempo``, ``energy``, ``key``,
            ``scale`` and ``embedding_vector`` keys; missing attributes
            become None.
        profile: Profile dict returned by ``build_profile``.
        limit: Maximum number of suggestions to return. None means no cap;
            zero or a negative value returns an empty list.
        excluded_ids: Optional iterable of item ids already in the playlist.
        excluded_signatures: Optional iterable of ``(title, author)``
            signatures already in the playlist.
        max_per_artist: Maximum picks for one normalized artist name
            (default 3). None or <= 0 disables the cap.

    Returns:
        List of at most ``limit`` dicts with keys ``item_id``, ``title``,
        ``author``, ``album``, ``tempo``, ``energy``, ``key``, ``scale`` and
        ``fit``. Attributes are passed through with numpy scalars converted
        to native Python values, and ``fit`` is a Python float rounded to 4
        decimals. The returned list and dicts are JSON-serializable.
    """
    if candidate_rows is None:
        return []
    try:
        limit_value = len(candidate_rows) if limit is None else int(limit)
    except (TypeError, ValueError):
        return []
    if limit_value <= 0:
        return []
    excluded_id_set = set() if excluded_ids is None else set(excluded_ids)
    if excluded_signatures is None:
        excluded_signature_set = set()
    else:
        excluded_signature_set = {tuple(signature) for signature in excluded_signatures}
    artist_cap = None
    if max_per_artist is not None:
        try:
            parsed_cap = int(max_per_artist)
        except (TypeError, ValueError):
            parsed_cap = 0
        if parsed_cap > 0:
            artist_cap = parsed_cap
    scored = []
    for row in candidate_rows:
        if not isinstance(row, Mapping):
            continue
        item_id = _native_scalar(row.get('item_id'))
        if item_id is None:
            continue
        try:
            if item_id in excluded_id_set:
                continue
        except TypeError:
            continue
        signature = signature_for_row(row)
        if signature in excluded_signature_set:
            continue
        fit = candidate_fit(row.get('embedding_vector'), profile)
        if fit is None:
            continue
        scored.append((fit, row, item_id, signature))
    scored.sort(
        key=lambda entry: (
            -entry[0],
            _text_sort_key(entry[1].get('title')),
            _text_sort_key(entry[1].get('author')),
            _item_id_sort_key(entry[2]),
        )
    )
    results = []
    seen_signatures = set()
    artist_counts = {}
    for fit, row, item_id, signature in scored:
        if len(results) >= limit_value:
            break
        if signature in seen_signatures:
            continue
        artist_key = _normalize_text(row.get('author'))
        if artist_cap is not None and artist_counts.get(artist_key, 0) >= artist_cap:
            continue
        seen_signatures.add(signature)
        artist_counts[artist_key] = artist_counts.get(artist_key, 0) + 1
        results.append(
            {
                'item_id': item_id,
                'title': _native_scalar(row.get('title')),
                'author': _native_scalar(row.get('author')),
                'album': _native_scalar(row.get('album')),
                'tempo': _native_scalar(row.get('tempo')),
                'energy': _native_scalar(row.get('energy')),
                'key': _native_scalar(row.get('key')),
                'scale': _native_scalar(row.get('scale')),
                'fit': round(float(fit), 4),
            }
        )
    return results
