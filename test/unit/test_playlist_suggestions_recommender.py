# AudioMuse-AI - https://github.com/NeptuneHub/AudioMuse-AI
# Copyright (C) 2025 NeptuneHub
# SPDX-License-Identifier: AGPL-3.0-only
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License v3.0. See the LICENSE file
# in the project root or <https://github.com/NeptuneHub/AudioMuse-AI/blob/main/LICENSE>

"""Tests for the Playlist Suggestions pure numeric recommender.

Main Features:
* normalize_vector rejects None, empty, non-finite, non-1D and zero-norm
  input and returns float32 unit vectors for usable embeddings.
* build_profile keeps only usable unique seeds, reports a unit float32
  centroid and the seed_vectors matrix needed for the true mean cosine fit.
* candidate_fit returns the clipped actual mean pairwise cosine similarity,
  which differs numerically from the centroid dot product.
* rank_candidates enforces playlist id and signature exclusion, duplicate
  suppression, per-artist caps, limit and deterministic tie-breaks, and
  returns JSON-ready attribute passthrough rows with fit rounded to 4 dp.
"""

import ast
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import pytest

_MODULE_PATH = (
    Path(__file__).resolve().parents[2] / 'plugins' / 'playlist_suggestions' / 'recommender.py'
)
_SPEC = importlib.util.spec_from_file_location(
    'playlist_suggestions_recommender_under_test', _MODULE_PATH
)
recommender = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(recommender)


ORTHOGONAL_SEEDS = [
    {
        'item_id': 'seed-1',
        'title': 'Seed One',
        'author': 'Seed Artist',
        'embedding_vector': [1.0, 0.0],
    },
    {
        'item_id': 'seed-2',
        'title': 'Seed Two',
        'author': 'Seed Artist',
        'embedding_vector': [0.0, 1.0],
    },
    {
        'item_id': 'seed-3',
        'title': 'Unanalyzed Seed',
        'author': 'Mystery Act',
        'embedding_vector': None,
    },
]

PROFILE_KEYS = ['centroid', 'seed_ids', 'dimension', 'seed_count', 'seed_vectors']
RESULT_KEYS = [
    'item_id',
    'title',
    'author',
    'album',
    'tempo',
    'energy',
    'key',
    'scale',
    'fit',
]


def _candidate(item_id, vector, title, author, **overrides):
    row = {
        'item_id': item_id,
        'title': title,
        'author': author,
        'album': 'Album ' + str(item_id),
        'tempo': 120.0,
        'energy': 0.5,
        'key': 5,
        'scale': 'major',
        'embedding_vector': vector,
    }
    row.update(overrides)
    return row


def _orthogonal_profile():
    return recommender.build_profile(ORTHOGONAL_SEEDS)


def _artist_cap_candidates():
    return [
        _candidate('a1', [1.0, 1.0], 'Band Song 1', 'The Band'),
        _candidate('a2', [3.0, 4.0], 'Band Song 2', 'the  band'),
        _candidate('a3', [1.0, 0.0], 'Band Song 3', ' THE BAND '),
        _candidate('a4', [0.0, 1.0], 'Band Song 4', 'The Band'),
        _candidate('b1', [3.0, 4.0], 'Other Song 1', 'Another Artist'),
        _candidate('b2', [1.0, 0.0], 'Other Song 2', 'another  artist'),
        _candidate('c1', [1.0, -1.0], 'Third Act', 'Third Artist'),
    ]


def test_recommender_imports_only_stdlib_and_numpy():
    tree = ast.parse(_MODULE_PATH.read_text(encoding='utf-8'))
    roots = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots.update(alias.name.split('.')[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert node.level == 0
            assert node.module is not None
            roots.add(node.module.split('.')[0])
    allowed = set(sys.stdlib_module_names) | {'numpy'}
    assert roots <= allowed
    assert 'numpy' in roots
    for forbidden in ('flask', 'database', 'tasks', 'plugin', 'sqlalchemy', 'requests', 'config'):
        assert forbidden not in roots


def test_recommender_source_is_ascii_lf_with_agpl_header_and_docstring():
    source = _MODULE_PATH.read_text(encoding='utf-8')
    assert source.isascii()
    assert '\r' not in source
    assert source.endswith('\n')
    assert 'SPDX-License-Identifier: AGPL-3.0-only' in source.splitlines()[2]
    assert ast.get_docstring(ast.parse(source))


@pytest.mark.parametrize(
    'values',
    [
        None,
        [],
        np.array([], dtype=np.float32),
        np.array([], dtype=np.float64),
        [0.0, 0.0, 0.0],
        np.zeros(4, dtype=np.float32),
        [float('nan'), 1.0],
        [1.0, float('inf')],
        [float('-inf'), 0.0],
        [[1.0, 0.0], [0.0, 1.0]],
        np.zeros((0, 2), dtype=np.float32),
        5.0,
        'abc',
        ['a', 'b'],
        [1.0, None],
        [[1.0], [1.0, 2.0]],
        [1e39, 0.0],
        [3e38, 4e38],
    ],
)
def test_normalize_vector_returns_none_for_unusable_values(values):
    assert recommender.normalize_vector(values) is None


@pytest.mark.parametrize(
    'values, expected',
    [
        ([3.0, 4.0], [0.6, 0.8]),
        ([-3.0, -4.0], [-0.6, -0.8]),
        ((0.0, 5.0), [0.0, 1.0]),
        (np.array([1.0, 0.0], dtype=np.float64), [1.0, 0.0]),
        ([1e-30, 1e-30], [0.70710677, 0.70710677]),
        ([3e38, 3e38], [0.70710677, 0.70710677]),
        ([1e-44, 0.0], [1.0, 0.0]),
    ],
)
def test_normalize_vector_returns_float32_unit_vector(values, expected):
    unit = recommender.normalize_vector(values)
    assert isinstance(unit, np.ndarray)
    assert unit.dtype == np.float32
    assert unit.ndim == 1
    assert unit.shape == (len(expected),)
    np.testing.assert_allclose(unit, np.array(expected, dtype=np.float32), rtol=0, atol=1e-6)
    assert float(np.linalg.norm(unit.astype(np.float64))) == pytest.approx(1.0, abs=1e-6)


def test_normalize_vector_preserves_direction_and_does_not_mutate_input():
    original = np.array([3.0, 4.0], dtype=np.float32)
    unit = recommender.normalize_vector(original)
    assert unit is not original
    np.testing.assert_array_equal(original, np.array([3.0, 4.0], dtype=np.float32))
    assert float(np.dot(unit, original)) == pytest.approx(5.0, abs=1e-5)


def test_build_profile_returns_documented_keys_and_shapes_for_orthogonal_seeds():
    profile = _orthogonal_profile()
    assert list(profile.keys()) == PROFILE_KEYS
    assert profile['seed_ids'] == ['seed-1', 'seed-2']
    assert profile['dimension'] == 2
    assert profile['seed_count'] == 2
    assert type(profile['dimension']) is int
    assert type(profile['seed_count']) is int
    assert profile['centroid'].shape == (2,)
    assert profile['centroid'].dtype == np.float32
    assert profile['seed_vectors'].shape == (2, 2)
    assert profile['seed_vectors'].dtype == np.float32
    np.testing.assert_array_equal(
        profile['seed_vectors'], np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
    )
    np.testing.assert_allclose(
        profile['centroid'], np.array([0.70710677, 0.70710677], dtype=np.float32), rtol=0, atol=1e-6
    )


def test_build_profile_centroid_is_normalized_mean_of_unit_seed_vectors():
    rows = [
        {'item_id': 'a', 'embedding_vector': [3.0, 4.0]},
        {'item_id': 'b', 'embedding_vector': [0.0, 5.0]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['seed_ids'] == ['a', 'b']
    assert profile['dimension'] == 2
    assert profile['seed_count'] == 2
    np.testing.assert_allclose(
        profile['seed_vectors'],
        np.array([[0.6, 0.8], [0.0, 1.0]], dtype=np.float32),
        rtol=0,
        atol=1e-7,
    )
    np.testing.assert_allclose(
        profile['centroid'],
        np.array([0.31622777, 0.9486833], dtype=np.float32),
        rtol=0,
        atol=1e-6,
    )
    assert profile['centroid'].dtype == np.float32
    assert float(np.linalg.norm(profile['centroid'].astype(np.float64))) == pytest.approx(
        1.0, abs=1e-6
    )
    assert profile['centroid'][1] == pytest.approx(3.0 * profile['centroid'][0], rel=1e-5)


def test_build_profile_uses_only_usable_unique_first_seen_seeds():
    rows = [
        {'item_id': 'missing', 'embedding_vector': None},
        {'item_id': 'zero', 'embedding_vector': [0.0, 0.0]},
        {'item_id': 'nan', 'embedding_vector': [float('nan'), 1.0]},
        {'item_id': 'inf', 'embedding_vector': [float('inf'), 1.0]},
        {'item_id': 'empty', 'embedding_vector': []},
        {'item_id': 'matrix', 'embedding_vector': [[1.0, 0.0]]},
        {'item_id': 'text', 'embedding_vector': ['a', 'b']},
        {'item_id': 'no-embedding'},
        {'item_id': None, 'embedding_vector': [1.0, 0.0]},
        {'title': 'no id', 'embedding_vector': [1.0, 0.0]},
        'not a row',
        {'item_id': 'a', 'embedding_vector': [3.0, 4.0]},
        {'item_id': 'b', 'embedding_vector': np.array([0.0, 5.0], dtype=np.float32)},
        {'item_id': 'a', 'embedding_vector': [1.0, 0.0]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['seed_ids'] == ['a', 'b']
    assert profile['dimension'] == 2
    assert profile['seed_count'] == 2
    np.testing.assert_allclose(
        profile['seed_vectors'],
        np.array([[0.6, 0.8], [0.0, 1.0]], dtype=np.float32),
        rtol=0,
        atol=1e-7,
    )
    np.testing.assert_allclose(
        profile['centroid'],
        np.array([0.31622777, 0.9486833], dtype=np.float32),
        rtol=0,
        atol=1e-6,
    )


def test_build_profile_accepts_first_usable_occurrence_of_duplicate_item_id():
    rows = [
        {'item_id': 'a', 'embedding_vector': None},
        {'item_id': 'b', 'embedding_vector': [1.0, 0.0]},
        {'item_id': 'a', 'embedding_vector': [0.0, 1.0]},
        {'item_id': 'a', 'embedding_vector': [1.0, 1.0]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['seed_ids'] == ['b', 'a']
    assert profile['seed_count'] == 2
    np.testing.assert_array_equal(
        profile['seed_vectors'], np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
    )
    np.testing.assert_allclose(
        profile['centroid'], np.array([0.70710677, 0.70710677], dtype=np.float32), rtol=0, atol=1e-6
    )


def test_build_profile_skips_seeds_whose_dimension_differs_from_first_usable_seed():
    rows = [
        {'item_id': 'three-a', 'embedding_vector': [1.0, 0.0, 0.0]},
        {'item_id': 'two-a', 'embedding_vector': [1.0, 0.0]},
        {'item_id': 'three-b', 'embedding_vector': [0.0, 1.0, 0.0]},
        {'item_id': 'two-b', 'embedding_vector': [0.0, 1.0]},
        {'item_id': 'three-c', 'embedding_vector': [0.0, 0.0, 1.0]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['seed_ids'] == ['three-a', 'three-b', 'three-c']
    assert profile['dimension'] == 3
    assert profile['seed_count'] == 3
    np.testing.assert_array_equal(profile['seed_vectors'], np.eye(3, dtype=np.float32))
    np.testing.assert_allclose(
        profile['centroid'],
        np.array([0.57735026, 0.57735026, 0.57735026], dtype=np.float32),
        rtol=0,
        atol=1e-6,
    )
    assert recommender.candidate_fit([1.0, 0.0, 0.0], profile) == pytest.approx(1.0 / 3.0, abs=1e-7)
    assert recommender.candidate_fit([1.0, 0.0], profile) is None


@pytest.mark.parametrize(
    'seed_rows',
    [
        [],
        None,
        [{'item_id': 'x', 'embedding_vector': None}],
        [
            {'item_id': 'zero', 'embedding_vector': [0.0, 0.0]},
            {'embedding_vector': [1.0, 0.0]},
            'not a row',
        ],
    ],
)
def test_build_profile_returns_empty_seed_matrix_without_usable_seeds(seed_rows):
    profile = recommender.build_profile(seed_rows)
    assert list(profile.keys()) == PROFILE_KEYS
    assert profile['centroid'] is None
    assert profile['seed_ids'] == []
    assert profile['dimension'] is None
    assert profile['seed_count'] == 0
    assert type(profile['seed_count']) is int
    assert isinstance(profile['seed_vectors'], np.ndarray)
    assert profile['seed_vectors'].shape == (0, 0)
    assert profile['seed_vectors'].dtype == np.float32
    assert recommender.candidate_fit([1.0, 0.0], profile) is None


def test_build_profile_cancelling_seeds_clear_centroid_but_keep_seed_vectors():
    rows = [
        {'item_id': 'x', 'embedding_vector': [1.0, 0.0]},
        {'item_id': 'y', 'embedding_vector': [-1.0, 0.0]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['centroid'] is None
    assert profile['seed_ids'] == ['x', 'y']
    assert profile['dimension'] == 2
    assert profile['seed_count'] == 2
    np.testing.assert_array_equal(
        profile['seed_vectors'], np.array([[1.0, 0.0], [-1.0, 0.0]], dtype=np.float32)
    )
    assert recommender.candidate_fit([1.0, 0.0], profile) == 0.0
    assert recommender.candidate_fit([0.0, 1.0], profile) == 0.0
    assert recommender.candidate_fit([-3.0, -4.0], profile) == 0.0


def test_build_profile_near_cancelling_seeds_are_treated_as_zero_centroid():
    rows = [
        {'item_id': 'x', 'embedding_vector': [1.0, 0.0]},
        {'item_id': 'y', 'embedding_vector': [-1.0, 1e-7]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['seed_count'] == 2
    assert profile['seed_ids'] == ['x', 'y']
    assert profile['centroid'] is None
    assert profile['seed_vectors'].shape == (2, 2)
    assert profile['seed_vectors'].dtype == np.float32


def test_build_profile_converts_numpy_item_ids_to_python_ints():
    rows = [
        {'item_id': np.int64(7), 'embedding_vector': [3.0, 4.0]},
        {'item_id': np.int64(3), 'embedding_vector': [0.0, 5.0]},
    ]
    profile = recommender.build_profile(rows)
    assert profile['seed_ids'] == [7, 3]
    assert all(type(item_id) is int for item_id in profile['seed_ids'])
    assert list(profile.keys()) == PROFILE_KEYS


def test_candidate_fit_is_actual_mean_pairwise_cosine_not_centroid_dot():
    profile = _orthogonal_profile()
    assert recommender.candidate_fit([1.0, 0.0], profile) == pytest.approx(0.5, abs=1e-7)
    assert recommender.candidate_fit([0.0, 1.0], profile) == pytest.approx(0.5, abs=1e-7)
    assert recommender.candidate_fit([3.0, 4.0], profile) == pytest.approx(0.7, abs=1e-7)
    assert recommender.candidate_fit([1.0, 1.0], profile) == pytest.approx(
        1.0 / np.sqrt(2.0), abs=1e-7
    )
    assert recommender.candidate_fit([1.0, -1.0], profile) == pytest.approx(0.0, abs=1e-7)
    assert recommender.candidate_fit([-3.0, -4.0], profile) == pytest.approx(-0.7, abs=1e-7)
    warm_unit = recommender.normalize_vector([3.0, 4.0])
    centroid_dot = float(np.dot(warm_unit, profile['centroid']))
    mean_seed_norm = float(np.linalg.norm([0.5, 0.5]))
    assert centroid_dot == pytest.approx(0.9899495, abs=1e-6)
    assert recommender.candidate_fit([3.0, 4.0], profile) == pytest.approx(
        centroid_dot * mean_seed_norm, abs=1e-6
    )
    assert round(recommender.candidate_fit([3.0, 4.0], profile), 4) == 0.7
    assert round(centroid_dot, 4) == 0.9899


def test_candidate_fit_with_single_seed_equals_cosine_similarity():
    profile = recommender.build_profile([{'item_id': 'only', 'embedding_vector': [3.0, 4.0]}])
    assert recommender.candidate_fit([1.0, 0.0], profile) == pytest.approx(0.6, abs=1e-7)
    assert recommender.candidate_fit([0.0, 5.0], profile) == pytest.approx(0.8, abs=1e-7)
    assert recommender.candidate_fit([3.0, 4.0], profile) == pytest.approx(1.0, abs=1e-7)
    assert recommender.candidate_fit([-3.0, -4.0], profile) == pytest.approx(-1.0, abs=1e-7)
    assert recommender.candidate_fit([4.0, -3.0], profile) == pytest.approx(0.0, abs=1e-7)


def test_average_similarity_scenario_ranks_candidates_by_mean_pairwise_fit():
    profile = recommender.build_profile(
        [
            {'item_id': 'p1', 'embedding_vector': [1.0, 0.0, 0.0]},
            {'item_id': 'p2', 'embedding_vector': [0.0, 1.0, 0.0]},
        ]
    )
    assert profile['seed_vectors'].shape == (2, 3)
    candidates = [
        _candidate('c1', [1.0, 1.0, 0.0], 'Best Fit', 'Band A'),
        _candidate('c2', [1.0, 0.3, 0.0], 'Runner Up', 'Band B'),
        _candidate('c3', [0.0, 0.0, 1.0], 'Different', 'Band C'),
    ]
    assert recommender.candidate_fit([1.0, 1.0, 0.0], profile) == pytest.approx(
        0.70710677, abs=1e-7
    )
    assert recommender.candidate_fit([1.0, 0.3, 0.0], profile) == pytest.approx(
        0.62258709, abs=1e-6
    )
    assert recommender.candidate_fit([0.0, 0.0, 1.0], profile) == 0.0
    ranked = recommender.rank_candidates(candidates, profile, 3, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == ['c1', 'c2', 'c3']
    assert [row['fit'] for row in ranked] == [0.7071, 0.6226, 0.0]


def test_candidate_fit_returns_python_float_for_list_tuple_and_array_inputs():
    profile = _orthogonal_profile()
    inputs = [
        [3.0, 4.0],
        (3.0, 4.0),
        np.array([3.0, 4.0], dtype=np.float64),
        np.array([3.0, 4.0], dtype=np.float32),
    ]
    for values in inputs:
        fit = recommender.candidate_fit(values, profile)
        assert type(fit) is float
        assert fit == pytest.approx(0.7, abs=1e-7)


def test_candidate_fit_does_not_mutate_profile_seed_vectors():
    profile = _orthogonal_profile()
    before = profile['seed_vectors'].copy()
    recommender.candidate_fit([3.0, 4.0], profile)
    np.testing.assert_array_equal(profile['seed_vectors'], before)


@pytest.mark.parametrize(
    'values',
    [
        None,
        [],
        [0.0, 0.0],
        [float('nan'), 1.0],
        [float('inf'), 0.0],
        [float('-inf'), 0.0],
        [[1.0, 0.0]],
        [1.0, 0.0, 0.0],
        ['a', 'b'],
        [1.0, None],
        5.0,
    ],
)
def test_candidate_fit_returns_none_for_unusable_candidates(values):
    assert recommender.candidate_fit(values, _orthogonal_profile()) is None


@pytest.mark.parametrize(
    'profile',
    [
        None,
        [],
        'profile',
        {},
        {'seed_vectors': None},
        {'seed_vectors': []},
        {'seed_vectors': np.zeros((0, 0), dtype=np.float32)},
        {'seed_vectors': np.zeros((0, 2), dtype=np.float32)},
        {'seed_vectors': np.array([1.0, 0.0], dtype=np.float32)},
        {'seed_vectors': np.zeros((2, 0), dtype=np.float32)},
        {'seed_vectors': [[float('nan'), 0.0], [0.0, 1.0]]},
        {'seed_vectors': [[float('inf'), 0.0]]},
        {'seed_vectors': 'nope'},
        {'seed_vectors': np.eye(2, dtype=np.float32), 'dimension': 3},
        {'seed_vectors': np.eye(2, dtype=np.float32), 'dimension': 'two'},
    ],
)
def test_candidate_fit_returns_none_for_unusable_profiles(profile):
    assert recommender.candidate_fit([1.0, 0.0], profile) is None


def test_candidate_fit_clips_unnormalized_profile_output_to_unit_interval():
    oversized = {
        'seed_vectors': np.array([[2.0, 0.0], [2.0, 0.0]], dtype=np.float32),
        'dimension': 2,
    }
    assert recommender.candidate_fit([1.0, 0.0], oversized) == 1.0
    assert recommender.candidate_fit([-1.0, 0.0], oversized) == -1.0


def test_candidate_fit_clips_unit_seed_float32_rounding_overshoot():
    raw = [0.4923026996099711, -0.3462572069177483, 0.7603295950398918]
    profile = recommender.build_profile([{'item_id': 'only', 'embedding_vector': raw}])
    unit = recommender.normalize_vector(raw)
    raw_mean_dot = float(np.mean(profile['seed_vectors'] @ unit, dtype=np.float64))
    assert raw_mean_dot > 1.0
    assert recommender.candidate_fit(raw, profile) == 1.0
    assert recommender.candidate_fit([-value for value in raw], profile) == -1.0
    ranked = recommender.rank_candidates(
        [_candidate('clip', raw, 'Clip', 'Artist')], profile, 5, max_per_artist=None
    )
    assert ranked[0]['fit'] == 1.0


def test_candidate_fit_trusts_seed_matrix_columns_when_dimension_key_is_absent():
    profile = {'seed_vectors': np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)}
    assert recommender.candidate_fit([3.0, 4.0], profile) == pytest.approx(0.7, abs=1e-7)


def test_rank_candidates_orders_by_actual_mean_cosine_fit():
    profile = _orthogonal_profile()
    candidates = [
        _candidate('top', [1.0, 1.0], 'Centroid Kid', 'Artist A'),
        _candidate('warm', [3.0, 4.0], 'Warm One', 'Artist B'),
        _candidate('mid', [1.0, 0.0], 'Middle One', 'Artist C'),
        _candidate('flat', [1.0, -1.0], 'Flat One', 'Artist D'),
        _candidate('cold', [-3.0, -4.0], 'Cold One', 'Artist E'),
    ]
    ranked = recommender.rank_candidates(candidates, profile, 10)
    assert [row['item_id'] for row in ranked] == ['top', 'warm', 'mid', 'flat', 'cold']
    assert [row['fit'] for row in ranked] == [0.7071, 0.7, 0.5, 0.0, -0.7]
    assert all(type(row['fit']) is float for row in ranked)
    expected_fits = {
        row['item_id']: round(recommender.candidate_fit(row['embedding_vector'], profile), 4)
        for row in candidates
    }
    assert {row['item_id']: row['fit'] for row in ranked} == expected_fits


@pytest.mark.parametrize(
    'limit, expected_ids',
    [
        (0, []),
        (-3, []),
        (1, ['top']),
        (3, ['top', 'warm', 'mid']),
        (5, ['top', 'warm', 'mid', 'flat', 'cold']),
        (99, ['top', 'warm', 'mid', 'flat', 'cold']),
        (None, ['top', 'warm', 'mid', 'flat', 'cold']),
    ],
)
def test_rank_candidates_respects_limit(limit, expected_ids):
    candidates = [
        _candidate('top', [1.0, 1.0], 'Centroid Kid', 'Artist A'),
        _candidate('warm', [3.0, 4.0], 'Warm One', 'Artist B'),
        _candidate('mid', [1.0, 0.0], 'Middle One', 'Artist C'),
        _candidate('flat', [1.0, -1.0], 'Flat One', 'Artist D'),
        _candidate('cold', [-3.0, -4.0], 'Cold One', 'Artist E'),
    ]
    ranked = recommender.rank_candidates(candidates, _orthogonal_profile(), limit)
    assert [row['item_id'] for row in ranked] == expected_ids


def test_rank_candidates_excludes_playlist_item_ids():
    profile = _orthogonal_profile()
    candidates = [
        _candidate('seed-1', [1.0, 0.0], 'Seed One', 'Seed Artist'),
        _candidate('seed-2', [0.0, 1.0], 'Seed Two', 'Seed Artist'),
        _candidate('already', [1.0, 1.0], 'Already There', 'Artist Z'),
        _candidate('keep', [3.0, 4.0], 'Keep Me', 'Artist K'),
    ]
    excluded = {'seed-1', 'seed-2', 'already'}
    ranked = recommender.rank_candidates(
        candidates, profile, 10, excluded_ids=excluded, max_per_artist=None
    )
    assert [row['item_id'] for row in ranked] == ['keep']
    assert ranked[0]['fit'] == 0.7
    assert excluded == {'seed-1', 'seed-2', 'already'}


@pytest.mark.parametrize('container', [set, list, tuple, np.array])
def test_rank_candidates_accepts_excluded_id_iterables(container):
    candidates = [
        _candidate('seed-1', [1.0, 0.0], 'Seed One', 'Seed Artist'),
        _candidate('seed-2', [0.0, 1.0], 'Seed Two', 'Seed Artist'),
        _candidate('already', [1.0, 1.0], 'Already There', 'Artist Z'),
        _candidate('keep', [3.0, 4.0], 'Keep Me', 'Artist K'),
    ]
    ranked = recommender.rank_candidates(
        candidates,
        _orthogonal_profile(),
        10,
        excluded_ids=container(['seed-1', 'already']),
        max_per_artist=None,
    )
    assert [row['item_id'] for row in ranked] == ['keep', 'seed-2']


def test_rank_candidates_excludes_playlist_signatures_including_unanalyzed_tracks():
    profile = _orthogonal_profile()
    signatures = recommender.build_playlist_signatures(ORTHOGONAL_SEEDS)
    candidates = [
        _candidate('dup-unanalyzed', [1.0, 1.0], '  UNANALYZED   seed ', ' mystery\tact '),
        _candidate('dup-seed', [1.0, 1.0], 'Seed One', 'Seed Artist'),
        _candidate('fresh', [3.0, 4.0], 'Unanalyzed Seed', 'Different Act'),
    ]
    ranked = recommender.rank_candidates(
        candidates, profile, 10, excluded_signatures=signatures, max_per_artist=None
    )
    assert [row['item_id'] for row in ranked] == ['fresh']
    assert ranked[0]['fit'] == 0.7


@pytest.mark.parametrize(
    'title, author',
    [
        ('  HELLO\t world ', 'The   BAND'),
        ('Hello World', 'the band'),
        ('hello\nworld', 'The Band'),
    ],
)
def test_excluded_signatures_match_case_and_whitespace_variants(title, author):
    candidates = [
        _candidate('blocked', [1.0, 1.0], title, author),
        _candidate('allowed', [1.0, 1.0], 'Hello World', 'Another Band'),
    ]
    ranked = recommender.rank_candidates(
        candidates,
        _orthogonal_profile(),
        10,
        excluded_signatures={('hello world', 'the band')},
        max_per_artist=None,
    )
    assert [row['item_id'] for row in ranked] == ['allowed']


def test_excluded_signatures_accept_any_iterable_of_pairs():
    candidates = [
        _candidate('blocked', [1.0, 1.0], 'Hello World', 'The Band'),
        _candidate('allowed', [1.0, 1.0], 'Hello World', 'Another Band'),
    ]
    excluded_pairs = [['hello world', 'the band']]
    for signatures in (excluded_pairs, tuple(tuple(pair) for pair in excluded_pairs)):
        ranked = recommender.rank_candidates(
            candidates,
            _orthogonal_profile(),
            10,
            excluded_signatures=signatures,
            max_per_artist=None,
        )
        assert [row['item_id'] for row in ranked] == ['allowed']


def test_rank_candidates_keeps_only_highest_fit_of_structural_duplicates():
    profile = _orthogonal_profile()
    candidates = [
        _candidate('dup-low', [3.0, 4.0], '  echoes ', ' THE   band '),
        _candidate('dup-mid', [1.0, 0.0], 'Echoes', 'the band'),
        _candidate('dup-high', [1.0, 1.0], 'Echoes', 'The Band'),
        _candidate('other-author', [1.0, 0.0], 'Echoes', 'Other Band'),
        _candidate('other-title', [1.0, 0.0], 'Echoes II', 'The Band'),
    ]
    ranked = recommender.rank_candidates(candidates, profile, 10, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == ['dup-high', 'other-author', 'other-title']
    assert [row['fit'] for row in ranked] == [0.7071, 0.5, 0.5]
    limited = recommender.rank_candidates(candidates, profile, 2, max_per_artist=None)
    assert [row['item_id'] for row in limited] == ['dup-high', 'other-author']


def test_rank_candidates_breaks_fit_ties_by_title_then_author_deterministically():
    profile = _orthogonal_profile()
    candidates = [
        _candidate('zulu-title', [3.0, 4.0], 'Zulu', 'Artist A'),
        _candidate('alpha-title', [4.0, 3.0], 'Alpha', 'Artist A'),
        _candidate('same-title-zeta', [0.0, 1.0], 'Same Title', 'Zeta'),
        _candidate('same-title-alpha', [1.0, 0.0], 'Same Title', 'Alpha'),
        _candidate('bravo', [1.0, 0.0], 'Bravo', 'Artist B'),
    ]
    expected = [
        'alpha-title',
        'zulu-title',
        'bravo',
        'same-title-alpha',
        'same-title-zeta',
    ]
    ranked = recommender.rank_candidates(candidates, profile, 10, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == expected
    assert [row['fit'] for row in ranked] == [0.7, 0.7, 0.5, 0.5, 0.5]
    reversed_ranked = recommender.rank_candidates(
        list(reversed(candidates)), profile, 10, max_per_artist=None
    )
    assert [row['item_id'] for row in reversed_ranked] == expected
    repeated = recommender.rank_candidates(candidates, profile, 10, max_per_artist=None)
    assert [row['item_id'] for row in repeated] == expected


def test_rank_candidates_treats_missing_title_as_empty_string_when_breaking_ties():
    candidates = [
        _candidate('titled', [1.0, 0.0], 'Alpha', 'Artist A'),
        _candidate('untitled', [0.0, 1.0], None, 'Artist B'),
    ]
    ranked = recommender.rank_candidates(candidates, _orthogonal_profile(), 10, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == ['untitled', 'titled']
    assert [row['title'] for row in ranked] == [None, 'Alpha']
    assert [row['fit'] for row in ranked] == [0.5, 0.5]


def test_item_id_sort_key_orders_none_numbers_then_strings_deterministically():
    key = recommender._item_id_sort_key
    values = ['b', 10, 2.5, None, 'a', 2]
    assert sorted(values, key=key) == [None, 2, 2.5, 10, 'a', 'b']


@pytest.mark.parametrize(
    'max_per_artist, expected_ids',
    [
        (3, ['a1', 'a2', 'b1', 'a3', 'b2', 'c1']),
        (2, ['a1', 'a2', 'b1', 'b2', 'c1']),
        (1, ['a1', 'b1', 'c1']),
        (None, ['a1', 'a2', 'b1', 'a3', 'a4', 'b2', 'c1']),
        (0, ['a1', 'a2', 'b1', 'a3', 'a4', 'b2', 'c1']),
        (-2, ['a1', 'a2', 'b1', 'a3', 'a4', 'b2', 'c1']),
    ],
)
def test_artist_cap_counts_normalized_artist_picks_across_result(max_per_artist, expected_ids):
    ranked = recommender.rank_candidates(
        _artist_cap_candidates(),
        _orthogonal_profile(),
        10,
        max_per_artist=max_per_artist,
    )
    assert [row['item_id'] for row in ranked] == expected_ids


def test_default_artist_cap_is_three():
    ranked = recommender.rank_candidates(_artist_cap_candidates(), _orthogonal_profile(), 10)
    assert [row['item_id'] for row in ranked] == ['a1', 'a2', 'b1', 'a3', 'b2', 'c1']


@pytest.mark.parametrize(
    'limit, expected_ids',
    [
        (2, ['a1', 'a2']),
        (4, ['a1', 'a2', 'b1', 'b2']),
        (5, ['a1', 'a2', 'b1', 'b2', 'c1']),
    ],
)
def test_artist_cap_interacts_with_limit_across_returned_result(limit, expected_ids):
    ranked = recommender.rank_candidates(
        _artist_cap_candidates(), _orthogonal_profile(), limit, max_per_artist=2
    )
    assert [row['item_id'] for row in ranked] == expected_ids


def test_artist_cap_counts_only_picked_rows_not_duplicate_skips():
    candidates = [
        _candidate('a1', [1.0, 1.0], 'Band Song 1', 'The Band'),
        _candidate('a1-alias', [3.0, 4.0], ' band   song 1 ', 'the band'),
        _candidate('a2', [3.0, 4.0], 'Band Song 2', 'The Band'),
        _candidate('a3', [1.0, 0.0], 'Band Song 3', 'The Band'),
        _candidate('b1', [1.0, 0.0], 'Other Song', 'Another Artist'),
    ]
    ranked = recommender.rank_candidates(candidates, _orthogonal_profile(), 10, max_per_artist=2)
    assert [row['item_id'] for row in ranked] == ['a1', 'a2', 'b1']
    assert [row['fit'] for row in ranked] == [0.7071, 0.7, 0.5]


def test_blank_authors_share_one_unknown_artist_cap_bucket():
    candidates = [
        _candidate('blank-one', [1.0, 1.0], 'Blank One', None),
        _candidate('blank-two', [3.0, 4.0], 'Blank Two', '   '),
        _candidate('blank-three', [4.0, 3.0], 'Blank Three', ''),
        _candidate('real', [1.0, 0.0], 'Real Song', 'Real Artist'),
    ]
    ranked = recommender.rank_candidates(candidates, _orthogonal_profile(), 10, max_per_artist=2)
    assert [row['item_id'] for row in ranked] == ['blank-one', 'blank-three', 'real']
    assert [row['author'] for row in ranked] == [None, '', 'Real Artist']


def test_rank_candidates_skips_unusable_and_mismatched_embeddings():
    candidates = [
        _candidate('good', [3.0, 4.0], 'Good Song', 'Artist Good'),
        {
            'item_id': 'wrong-dim',
            'title': 'Wrong Dim',
            'author': 'Artist W',
            'embedding_vector': [1.0, 0.0, 0.0],
        },
        {
            'item_id': 'zero',
            'title': 'Zero',
            'author': 'Artist Z',
            'embedding_vector': [0.0, 0.0],
        },
        {
            'item_id': 'nan',
            'title': 'Nan',
            'author': 'Artist N',
            'embedding_vector': [float('nan'), 1.0],
        },
        {
            'item_id': 'inf',
            'title': 'Inf',
            'author': 'Artist I',
            'embedding_vector': [float('inf'), 0.0],
        },
        {
            'item_id': 'empty',
            'title': 'Empty',
            'author': 'Artist E',
            'embedding_vector': [],
        },
        {
            'item_id': 'none',
            'title': 'None',
            'author': 'Artist O',
            'embedding_vector': None,
        },
        {'item_id': 'missing-key', 'title': 'Missing Key', 'author': 'Artist M'},
        {
            'item_id': 'matrix',
            'title': 'Matrix',
            'author': 'Artist T',
            'embedding_vector': [[1.0, 0.0]],
        },
        {
            'item_id': 'text-vector',
            'title': 'Text Vector',
            'author': 'Artist V',
            'embedding_vector': ['a', 'b'],
        },
        _candidate('float64', np.array([1.0, 1.0], dtype=np.float64), 'Float64', 'Artist F'),
        _candidate('float32', np.array([1.0, 0.0], dtype=np.float32), 'Float32', 'Artist G'),
        {**_candidate('no-id', [1.0, 1.0], 'No Id', 'Artist U'), 'item_id': None},
        None,
        'not a row',
    ]
    ranked = recommender.rank_candidates(candidates, _orthogonal_profile(), 10, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == ['float64', 'good', 'float32']
    assert [row['fit'] for row in ranked] == [0.7071, 0.7, 0.5]


def test_rank_candidates_returns_empty_for_empty_or_missing_profile():
    candidates = [_candidate('ok', [1.0, 0.0], 'OK Song', 'Artist')]
    empty_profile = recommender.build_profile([])
    assert recommender.rank_candidates(candidates, empty_profile, 10) == []
    assert recommender.rank_candidates(candidates, None, 10) == []
    assert recommender.rank_candidates(candidates, {'seed_vectors': None}, 10) == []
    assert recommender.rank_candidates(candidates, {}, 10) == []


def test_rank_candidates_scores_cancelling_seed_profile_from_seed_vectors():
    cancelling = recommender.build_profile(
        [
            {'item_id': 'x', 'embedding_vector': [1.0, 0.0]},
            {'item_id': 'y', 'embedding_vector': [-1.0, 0.0]},
        ]
    )
    assert cancelling['centroid'] is None
    candidates = [
        _candidate('zulu', [1.0, 0.0], 'Zulu', 'Artist Z'),
        _candidate('alpha', [0.0, 1.0], 'Alpha', 'Artist A'),
        _candidate('negative', [-3.0, -4.0], 'Middle', 'Artist M'),
    ]
    ranked = recommender.rank_candidates(candidates, cancelling, 10, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == ['alpha', 'negative', 'zulu']
    assert [row['fit'] for row in ranked] == [0.0, 0.0, 0.0]


def test_rank_candidates_rounds_fit_to_four_decimals():
    profile = recommender.build_profile([{'item_id': 'seed', 'embedding_vector': [3.0, 1.0]}])
    cases = [
        ([3.0, 1.0], 1.0),
        ([2.0, 1.0], 0.9899),
        ([1.0, 0.0], 0.9487),
        ([3.0, 4.0], 0.8222),
        ([4.0, 3.0], 0.9487),
        ([0.0, 1.0], 0.3162),
        ([1.0, -1.0], 0.4472),
        ([-1.0, 0.0], -0.9487),
        ([-3.0, -1.0], -1.0),
        ([-4.0, 3.0], -0.5692),
    ]
    for index, (vector, expected_fit) in enumerate(cases):
        candidates = [_candidate(f'c{index}', vector, f'Case {index}', 'Artist')]
        ranked = recommender.rank_candidates(candidates, profile, 10, max_per_artist=None)
        assert len(ranked) == 1
        assert ranked[0]['fit'] == expected_fit
        assert type(ranked[0]['fit']) is float


def test_rank_candidates_passes_attributes_through_as_json_ready_types():
    profile = recommender.build_profile([{'item_id': 'seed', 'embedding_vector': [3.0, 1.0]}])
    full = {
        'item_id': np.int64(101),
        'title': 'Full Row',
        'author': 'Full Artist',
        'album': 'Full Album',
        'tempo': 123.456,
        'energy': np.float32(0.8125),
        'key': np.int64(7),
        'scale': 'major',
        'embedding_vector': [1.0, 0.0],
    }
    sparse = {'item_id': 'sparse', 'title': 'Sparse', 'embedding_vector': [0.0, 1.0]}
    negative = {
        'item_id': 'negative',
        'title': 'Negative',
        'author': 'Artist N',
        'embedding_vector': [-1.0, 0.0],
    }
    ranked = recommender.rank_candidates([full, sparse, negative], profile, 10, max_per_artist=None)
    assert [row['item_id'] for row in ranked] == [101, 'sparse', 'negative']
    assert [row['fit'] for row in ranked] == [0.9487, 0.3162, -0.9487]
    assert list(ranked[0].keys()) == RESULT_KEYS
    first = ranked[0]
    assert type(first['item_id']) is int
    assert first['item_id'] == 101
    assert first['title'] == 'Full Row'
    assert first['author'] == 'Full Artist'
    assert first['album'] == 'Full Album'
    assert first['tempo'] == 123.456
    assert first['energy'] == pytest.approx(0.8125, abs=1e-7)
    assert type(first['energy']) is float
    assert type(first['key']) is int
    assert first['key'] == 7
    assert first['scale'] == 'major'
    assert type(first['fit']) is float
    second = ranked[1]
    assert list(second.keys()) == RESULT_KEYS
    assert second['item_id'] == 'sparse'
    assert second['title'] == 'Sparse'
    assert [second[key] for key in ('author', 'album', 'tempo', 'energy', 'key', 'scale')] == [
        None,
        None,
        None,
        None,
        None,
        None,
    ]
    assert json.loads(json.dumps(ranked)) == ranked


def test_rank_candidates_preserves_falsy_attribute_values():
    profile = recommender.build_profile([{'item_id': 'seed', 'embedding_vector': [3.0, 1.0]}])
    zeroes = {
        'item_id': 0,
        'title': '',
        'author': '',
        'album': '',
        'tempo': 0.0,
        'energy': 0,
        'key': 0,
        'scale': '',
        'embedding_vector': [-3.0, -1.0],
    }
    ranked = recommender.rank_candidates([zeroes], profile, 10, max_per_artist=None)
    assert len(ranked) == 1
    row = ranked[0]
    assert row['item_id'] == 0
    assert row['title'] == ''
    assert row['author'] == ''
    assert row['album'] == ''
    assert row['tempo'] == 0.0
    assert row['energy'] == 0
    assert row['key'] == 0
    assert row['scale'] == ''
    assert row['fit'] == -1.0
    assert json.loads(json.dumps(row)) == row


def test_rank_candidates_does_not_mutate_candidate_rows_or_profile():
    profile = _orthogonal_profile()
    candidates = [
        _candidate('a', [3.0, 4.0], 'Alpha', 'Artist A'),
        _candidate('b', [1.0, 0.0], 'Beta', 'Artist B'),
    ]
    snapshots = [dict(row, embedding_vector=list(row['embedding_vector'])) for row in candidates]
    centroid_before = profile['centroid'].copy()
    seed_vectors_before = profile['seed_vectors'].copy()
    ranked = recommender.rank_candidates(candidates, profile, 10)
    assert [row['item_id'] for row in ranked] == ['a', 'b']
    for snapshot, row in zip(snapshots, candidates):
        assert set(row.keys()) == {
            'item_id',
            'title',
            'author',
            'album',
            'tempo',
            'energy',
            'key',
            'scale',
            'embedding_vector',
        }
        assert row['item_id'] == snapshot['item_id']
        assert row['title'] == snapshot['title']
        assert row['author'] == snapshot['author']
        assert row['embedding_vector'] == snapshot['embedding_vector']
    np.testing.assert_array_equal(profile['centroid'], centroid_before)
    np.testing.assert_array_equal(profile['seed_vectors'], seed_vectors_before)


def test_full_playlist_scenario_combines_profile_exclusions_duplicates_cap_and_limit():
    seed_rows = ORTHOGONAL_SEEDS
    profile = recommender.build_profile(seed_rows)
    assert profile['seed_count'] == 2
    excluded_ids = {'seed-1', 'seed-2', 'seed-3', 'already'}
    excluded_signatures = recommender.build_playlist_signatures(seed_rows)
    candidates = [
        _candidate('seed-1', [1.0, 0.0], 'Seed One', 'Seed Artist'),
        _candidate('already', [1.0, 1.0], 'Already There', 'Artist Z'),
        _candidate('seed-3-copy', [1.0, 1.0], 'Unanalyzed Seed', 'Mystery Act'),
        _candidate('dup-a', [1.0, 1.0], 'Fresh Song', 'Fresh Artist'),
        _candidate('dup-b', [3.0, 4.0], '  fresh   song ', ' FRESH artist '),
        _candidate('fresh-2', [3.0, 4.0], 'Second Fresh', 'Fresh Artist'),
        _candidate('fresh-3', [1.0, 0.0], 'Third Fresh', 'fresh  artist'),
        _candidate('other-1', [1.0, 0.0], 'Other One', 'Other Artist'),
        _candidate('bad-dim', [1.0, 0.0, 0.0], 'Bad Dim', 'Bad Artist'),
        _candidate('other-2', [0.0, 1.0], 'Other Two', 'Other Artist'),
    ]
    ranked = recommender.rank_candidates(
        candidates,
        profile,
        4,
        excluded_ids=excluded_ids,
        excluded_signatures=excluded_signatures,
        max_per_artist=2,
    )
    assert [row['item_id'] for row in ranked] == ['dup-a', 'fresh-2', 'other-1', 'other-2']
    assert [row['fit'] for row in ranked] == [0.7071, 0.7, 0.5, 0.5]
    assert [row['title'] for row in ranked] == [
        'Fresh Song',
        'Second Fresh',
        'Other One',
        'Other Two',
    ]
    assert all(type(row['fit']) is float for row in ranked)
    assert json.loads(json.dumps(ranked)) == ranked
    wider_limit = recommender.rank_candidates(
        candidates,
        profile,
        10,
        excluded_ids=excluded_ids,
        excluded_signatures=excluded_signatures,
        max_per_artist=2,
    )
    assert [row['item_id'] for row in wider_limit] == ['dup-a', 'fresh-2', 'other-1', 'other-2']
    uncapped = recommender.rank_candidates(
        candidates,
        profile,
        10,
        excluded_ids=excluded_ids,
        excluded_signatures=excluded_signatures,
        max_per_artist=None,
    )
    assert [row['item_id'] for row in uncapped] == [
        'dup-a',
        'fresh-2',
        'other-1',
        'other-2',
        'fresh-3',
    ]
