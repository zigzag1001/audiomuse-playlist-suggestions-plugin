"""Mock datasets for the Playlist Suggestions dev harness.

Pure data plus a few helpers. No Flask / DB imports here so the same data can be
inspected from unit-style checks or reused by other dev scripts.

The catalogue is built so the REAL plugin code (service.py + recommender.py)
produces the suggestions: every track carries a float32 "embedding" and the
fake database cursor in harness.py serves those embeddings to the real
embedding-scan fallback. Candidates sit at increasing angles on a circle while
playlist seeds cluster around angle 0, so cosine fit decreases monotonically
with the candidate index.
"""

import math

import numpy as np

DIM = 8

SERVERS = [
    {
        'server_id': 'srv-home',
        'name': 'Living Room',
        'server_type': 'navidrome',
        'is_default': True,
    },
    {
        'server_id': 'srv-office',
        'name': 'Office Navidrome',
        'server_type': 'navidrome',
        'is_default': False,
    },
]

HOME = 'srv-home'
OFFICE = 'srv-office'

LONG_PLAYLIST_NAMES = {
    'pl-focus': (
        'Deep Focus Flow - The Extended Late Night Coding Edition With A Very Long '
        'Descriptive Playlist Name That Has To Wrap Gracefully'
    ),
    'pl-empty': (
        'Sunday Morning Coffee And Slow Breakfast In The Garden With Friends And '
        'Fresh Croissants And Absolutely Nothing Else'
    ),
    'pl-unanalysed': (
        'Unanalysed Roadtrip Mixtapes From The Old Car Boot That Were Never Imported '
        'Into The Analysis Pipeline'
    ),
    'pl-full': (
        'Everything Already In Here - The Complete Catalogue Playlist That Has No '
        'Room Left For Any New Suggestions'
    ),
    'pl-office': (
        'Office Ambience For Long Afternoons Of Deep Work With Rain Outside The Window'
    ),
    'pl-office-empty': (
        'Lunch Break Queue That Is Still Waiting For Somebody To Add The First Song'
    ),
}

# (item_id, title, artist, album, tempo, energy, key, scale)
HOME_CANDIDATES = [
    (
        'nav-1001', 'Midnight City Lights', 'The Neon Harbour', 'After Hours',
        112, 0.74, 'C', 'major',
    ),
    (
        'nav-1002', 'Paper Planes Over Kyoto', 'Mira Solano', 'Slow Travel',
        96, 0.51, 'A', 'minor',
    ),
    (
        'nav-1003',
        'The Extraordinarily Long Song Title That Keeps Going and Going Until It '
        'Tests Every Wrapping Rule in the Layout (Extended Midnight Reprise)',
        'The United Orchestra of Somewhere Very Far Away and Beyond',
        'A Collection of Exceptionally Long Album Names, Volume Two: The Complete Sessions',
        130, 0.93, 'C#', 'minor',
    ),
    (
        'nav-1004', "Don't Stop the Music", "O'Brien & The Band", 'A < B > C',
        108, 0.66, 'G', 'major',
    ),
    (
        'nav-1005', 'Glass Elevator', 'Kite Parade', 'Highrise',
        118, 0.79, 'G', 'major',
    ),
    (
        'nav-1006', 'Slow Burn in the City', 'Amber Vale', 'Night Transit',
        102, 0.61, 'E', 'minor',
    ),
    (
        'nav-1007', 'No Fingerprint Waltz', 'The Analog Hearts', 'Lost Tape Sessions',
        None, None, None, None,
    ),
    (
        'nav-1008', 'Bad Timing Boogie', 'Static Bloom', 'Off By One',
        110, 0.68, 'Bb', 'major',
    ),
    (
        'nav-1009', 'Runaway Satellites', 'Juniper Static', 'Orbital Bloom',
        126, 0.88, 'D', 'minor',
    ),
    (
        'nav-1010', 'Cedar & Smoke', 'The Slow Lanterns', 'Porch Songs',
        84, 0.37, 'F', 'major',
    ),
    (
        'nav-1011', 'Afterglow Arcade', 'Pixel Monarch', 'Neon Cartography',
        122, 0.82, 'A', 'major',
    ),
    (
        'nav-1012', 'Quiet Harbour', 'Elin Marsh', 'Tidal',
        78, 0.31, 'Bb', 'major',
    ),
    (
        'nav-1013', 'Golden Hour Getaway', 'Saffron Drift', 'Sundial',
        100, 0.58, 'E', 'major',
    ),
    (
        'nav-1014', 'Echoes in the Attic', 'The Paper Foxes', 'Dust & Daylight',
        92, 0.47, 'D', 'major',
    ),
    (
        'nav-1015', 'Chrome Hearts', 'Vanta Bloom', 'Nightdrive',
        128, 0.91, 'F', 'minor',
    ),
    (
        'nav-1016', 'Tangerine Skyline', 'Milo & The Mornings', 'Daybreak Radio',
        104, 0.57, 'G', 'major',
    ),
    (
        'nav-1017', 'Low Tide Lullaby', 'Harbor Lights Collective', 'Salt & Silver',
        72, 0.24, 'C', 'major',
    ),
    (
        'nav-1018', 'Electric Daydream', 'Nova Arcade', 'Cartridge Dreams',
        120, 0.77, 'A', 'minor',
    ),
    (
        'nav-1019', 'Wildflower Radio', 'June & The Meadow', 'Open Windows',
        98, 0.53, 'D', 'major',
    ),
    (
        'nav-1020', 'Last Train Home', 'The Lantern Society', 'Departures',
        90, 0.44, 'F', 'major',
    ),
]

# Extra songs only present in the `xss` scenario: hostile title / artist / album
# strings that must render as literal text and never execute in the page.
XSS_CANDIDATES = [
    (
        'nav-9001', '<img src=x onerror="window.__psiXss=1">',
        '<script>window.__psiXss=2</script> & Co',
        '"><svg onload="window.__psiXss=3">',
        111, 0.5, 'C', 'major',
    ),
    (
        'nav-9002', '<b>Bold Move</b> & "Quotes"',
        "O'Brien <i>and</i> The Band", 'Plain Album',
        99, 0.4, 'D', 'major',
    ),
]

OFFICE_CANDIDATES = [
    ('off-2001', 'Lobby Light', 'The Receptionists', 'Ground Floor', 100, 0.42, 'C', 'major'),
    ('off-2002', 'Free Coffee Friday', 'Breakroom Collective', 'Perks', 104, 0.48, 'G', 'major'),
    ('off-2003', 'Standing Desk Anthem', 'Ergo Ensemble', 'Adjustable', 116, 0.62, 'D', 'minor'),
    ('off-2004', 'Quiet Hours', 'The Librarians', 'Silence Please', 82, 0.28, 'F', 'major'),
    ('off-2005', 'Calendar Invite', 'Meeting Room Three', 'Tentative', 108, 0.55, 'A', 'minor'),
    ('off-2006', 'Elevator Jazz', 'The Button Pushers', 'Going Up', 94, 0.39, 'Bb', 'major'),
]

# The `providers` scenario adds one Jellyfin, Emby and Plex server (supported,
# each with a single playlist) plus a Lyrion row (unsupported). Existing
# scenarios keep using only the two Navidrome servers in SERVERS.
JELLYFIN = 'srv-jellyfin'
EMBY = 'srv-emby'
PLEX = 'srv-plex'
LYRION = 'srv-lyrion'

PROVIDER_SERVERS = [
    {
        'server_id': JELLYFIN,
        'name': 'Cinema Jellyfin',
        'server_type': 'jellyfin',
        'is_default': False,
    },
    {
        'server_id': EMBY,
        'name': 'Studio Emby',
        'server_type': 'emby',
        'is_default': False,
    },
    {
        'server_id': PLEX,
        'name': 'Attic Plex',
        'server_type': 'plex',
        'is_default': False,
    },
    {
        'server_id': LYRION,
        'name': 'Old Lyrion',
        'server_type': 'lyrion',
        'is_default': False,
    },
]

JELLYFIN_CANDIDATES = [
    ('jf-3001', 'Cinema Lights', 'The Projectionists', 'Reel One', 110, 0.70, 'C', 'major'),
    ('jf-3002', 'Matinee Morning', 'The Projectionists', 'Reel One', 104, 0.62, 'G', 'major'),
    ('jf-3003', 'Popcorn Overture', 'Marquee Ensemble', 'Showtime', 118, 0.80, 'D', 'minor'),
    ('jf-3004', 'Final Act', 'The Projectionists', 'Reel Two', 96, 0.52, 'A', 'minor'),
    ('jf-3005', 'Curtain Call', 'Marquee Ensemble', 'Showtime', 122, 0.86, 'E', 'major'),
]

EMBY_CANDIDATES = [
    ('em-4001', 'Studio Floor', 'The Session Players', 'Take One', 108, 0.66, 'D', 'major'),
    ('em-4002', 'Soundcheck Sunday', 'The Session Players', 'Take One', 100, 0.58, 'G', 'major'),
    ('em-4003', 'Control Room Glow', 'Fader Collective', 'Mixing Desk', 116, 0.74, 'A', 'minor'),
    ('em-4004', 'B-Side Bloom', 'The Session Players', 'Take Two', 92, 0.48, 'C', 'major'),
    ('em-4005', 'Mastering Suite', 'Fader Collective', 'Mixing Desk', 124, 0.84, 'F', 'major'),
]

PLEX_CANDIDATES = [
    ('px-5001', 'Attic Static', 'The Rooftop Society', 'Top Floor', 106, 0.64, 'E', 'minor'),
    ('px-5002', 'Dusty Turntable', 'The Rooftop Society', 'Top Floor', 98, 0.56, 'A', 'major'),
    ('px-5003', 'Velvet Rope Radio', 'Candlelight Club', 'After Dark', 120, 0.78, 'D', 'minor'),
    ('px-5004', 'Last Record Home', 'The Rooftop Society', 'Top Floor', 88, 0.44, 'G', 'major'),
    ('px-5005', 'Neon Basement', 'Candlelight Club', 'After Dark', 126, 0.88, 'Bb', 'major'),
]

LONG_ARTIST_SUFFIX = (
    ' featuring The Extremely Long Named Choir of the Greater Metropolitan Area and '
    'Friends of the Late Night Session'
)
LONG_TITLE_SUFFIX = (
    ' (The Never Ending Extended Club Mix with Reprise, Interlude and Hidden Bonus Track)'
)


def vector(angle):
    """Unit float32 vector on the angle circle embedded in the first two dims."""
    values = np.zeros(DIM, dtype=np.float32)
    values[0] = math.cos(angle)
    values[1] = math.sin(angle)
    return values


def _row(item_id, title, artist, album, tempo, energy, key, scale, embedding=None):
    return {
        'item_id': item_id,
        'title': title,
        'author': artist,
        'album': album,
        'tempo': tempo,
        'energy': energy,
        'key': key,
        'scale': scale,
        'embedding': embedding,
    }


def _seed_rows(prefix, count, start_angle, end_angle, title_prefix, artist):
    rows = []
    for index in range(count):
        fraction = index / max(1, count - 1)
        angle = start_angle + (end_angle - start_angle) * fraction
        rows.append(_row(
            f'{prefix}{index + 1:02d}',
            f'{title_prefix} {index + 1:02d}',
            artist,
            f'{title_prefix} Sessions',
            round(84 + (index % 9) * 5 + 0.5, 1),
            round(0.3 + (index % 7) * 0.08, 2),
            ['C', 'D', 'E', 'F', 'G', 'A', 'Bb'][index % 7],
            'major' if index % 3 else 'minor',
            vector(angle),
        ))
    return rows


def build_dataset(scenario='normal'):
    """Build the full fake library for a scenario.

    Returns a dict with:
      servers: list of server rows
      playlists: {server_id: [{'id','name','track_ids'}]}
      catalogue: {item_id: row}   (row['embedding'] is an ndarray or None)
      candidates: {server_id: [item_id]}  order does not matter, ids sort
      demo_null: set of item ids whose demo lookup answers null times
      demo_invalid: set of item ids whose demo lookup answers end <= start
      multi_server: bool
    """
    if scenario == 'providers':
        multi = True
        servers = [dict(SERVERS[0])] + [dict(row) for row in PROVIDER_SERVERS]
    else:
        multi = scenario != 'single_server'
        servers = [dict(row) for row in (SERVERS if multi else SERVERS[:1])]

    catalogue = {}
    candidates = {HOME: [], OFFICE: []}
    demo_null = set()
    demo_invalid = set()

    # ---- seeds ---------------------------------------------------------
    home_seeds = _seed_rows('nav-s', 38, -0.12, 0.12, 'Focus Loop', 'The Focus Collective')
    home_unanalysed = [
        _row(f'nav-u{index:02d}', f'Unplayed Interlude {index:02d}', 'The Focus Collective',
             'Unfiled Takes', None, None, None, None, None)
        for index in range(1, 5)
    ]
    roadtrip = [
        _row(f'nav-x{index:02d}', f'Roadtrip Tape {index:02d}', 'The Unknown Drivers',
             'Car Boot Recordings', None, None, None, None, None)
        for index in range(1, 13)
    ]
    office_seeds = _seed_rows('off-s', 8, -0.05, 0.05, 'Desk Loop', 'The Office Collective')

    for row in home_seeds + home_unanalysed + roadtrip + office_seeds:
        catalogue[row['item_id']] = row

    provider_playlists = {}
    if scenario == 'providers':
        provider_seeds = {
            JELLYFIN: _seed_rows('jf-s', 6, -0.08, 0.08, 'Cinema Loop', 'The Cinema Collective'),
            EMBY: _seed_rows('em-s', 6, -0.08, 0.08, 'Studio Loop', 'The Studio Collective'),
            PLEX: _seed_rows('px-s', 6, -0.08, 0.08, 'Attic Loop', 'The Attic Collective'),
        }
        for rows in provider_seeds.values():
            for row in rows:
                catalogue[row['item_id']] = row

    # ---- candidates ----------------------------------------------------
    home_specs = list(HOME_CANDIDATES)
    if scenario == 'xss':
        home_specs = list(XSS_CANDIDATES) + home_specs
    for position, spec in enumerate(home_specs):
        item_id, title, artist, album, tempo, energy, key, scale = spec
        if scenario == 'long_titles' and position < 8:
            title = title + LONG_TITLE_SUFFIX
            artist = artist + LONG_ARTIST_SUFFIX
            album = album + ' - Deluxe Collector Edition With Bonus Commentary'
        angle = 0.012 + position * 0.075
        row = _row(item_id, title, artist, album, tempo, energy, key, scale, vector(angle))
        catalogue[item_id] = row
        candidates[HOME].append(item_id)

    for position, spec in enumerate(OFFICE_CANDIDATES):
        item_id, title, artist, album, tempo, energy, key, scale = spec
        angle = 0.015 + position * 0.08
        row = _row(item_id, title, artist, album, tempo, energy, key, scale, vector(angle))
        catalogue[item_id] = row
        candidates[OFFICE].append(item_id)

    if scenario == 'providers':
        for server_id, specs in (
            (JELLYFIN, JELLYFIN_CANDIDATES),
            (EMBY, EMBY_CANDIDATES),
            (PLEX, PLEX_CANDIDATES),
        ):
            candidates[server_id] = []
            for position, spec in enumerate(specs):
                item_id, title, artist, album, tempo, energy, key, scale = spec
                angle = 0.012 + position * 0.075
                row = _row(item_id, title, artist, album, tempo, energy, key, scale, vector(angle))
                catalogue[item_id] = row
                candidates[server_id].append(item_id)
        provider_playlists = {
            JELLYFIN: [{
                'id': 'pl-jellyfin',
                'name': 'Cinema Favourites',
                'track_ids': [row['item_id'] for row in provider_seeds[JELLYFIN]],
            }],
            EMBY: [{
                'id': 'pl-emby',
                'name': 'Studio Sessions',
                'track_ids': [row['item_id'] for row in provider_seeds[EMBY]],
            }],
            PLEX: [{
                'id': 'pl-plex',
                'name': 'Attic After Hours',
                'track_ids': [row['item_id'] for row in provider_seeds[PLEX]],
            }],
        }

    # ---- demo lookup special cases ------------------------------------
    demo_null.update({'nav-1007'})
    demo_invalid.update({'nav-1008'})
    if scenario == 'demo_null':
        demo_null.update(candidates[HOME])
    if scenario == 'long_titles':
        demo_null.update({'nav-1005'})

    # ---- playlists -----------------------------------------------------
    home_focus_tracks = [row['item_id'] for row in home_seeds + home_unanalysed]
    full_tracks = [row['item_id'] for row in home_seeds + home_unanalysed]
    full_tracks += [item_id for item_id in candidates[HOME] if item_id.startswith('nav-10')]
    home_playlists = [
        {'id': 'pl-focus', 'name': 'Deep Focus Flow', 'track_ids': home_focus_tracks},
        {'id': 'pl-empty', 'name': 'Sunday Morning Coffee', 'track_ids': []},
        {
            'id': 'pl-unanalysed',
            'name': 'Unanalysed Roadtrip',
            'track_ids': [row['item_id'] for row in roadtrip],
        },
        {'id': 'pl-full', 'name': 'Everything Already In Here', 'track_ids': full_tracks},
    ]
    office_playlists = [
        {
            'id': 'pl-office',
            'name': 'Office Ambience',
            'track_ids': [row['item_id'] for row in office_seeds],
        },
        {'id': 'pl-office-empty', 'name': 'Lunch Break Queue', 'track_ids': []},
    ]

    if scenario == 'single_playlist':
        home_playlists = [p for p in home_playlists if p['id'] == 'pl-focus']
    if scenario == 'playlists_empty':
        home_playlists = []
    if scenario == 'long_titles':
        for playlist in home_playlists + office_playlists:
            if playlist['id'] in LONG_PLAYLIST_NAMES:
                playlist['name'] = LONG_PLAYLIST_NAMES[playlist['id']]
    if scenario == 'xss':
        for playlist in home_playlists:
            if playlist['id'] == 'pl-focus':
                playlist['name'] = '"><img src=x onerror="window.__psiXss=4"> Focus & Flow'

    playlists = {HOME: home_playlists, OFFICE: office_playlists}
    if scenario == 'providers':
        playlists = {HOME: home_playlists, **provider_playlists}
    allowed_servers = {row['server_id'] for row in servers}
    playlists = {sid: value for sid, value in playlists.items() if sid in allowed_servers}
    candidates = {sid: value for sid, value in candidates.items() if sid in allowed_servers}

    return {
        'servers': servers,
        'playlists': playlists,
        'catalogue': catalogue,
        'candidates': candidates,
        'demo_null': demo_null,
        'demo_invalid': demo_invalid,
        'multi_server': multi,
    }


SCENARIOS = {
    'normal': 'two Navidrome servers, 4 playlists on the default one, 20 ranked songs, mix of demo availability',
    'single_server': 'only the default Navidrome server (no multi-server pill or controls)',
    'providers': 'Navidrome default + Jellyfin, Emby and Plex servers (one playlist each) plus an unsupported Lyrion row',
    'single_playlist': 'one playlist on the default server (auto-select)',
    'neural_off': '/api/demo answers 503 (neural fingerprint disabled) -> opening preview',
    'demo_null': '/api/demo answers null times for every song -> opening preview',
    'demo_error': '/api/demo answers 500 -> opening preview',
    'audio_error': 'the audio stream answers 500 -> friendly playback error',
    'playlists_empty': '/api/playlists returns an empty list',
    'playlists_error': '/api/playlists fails (502)',
    'playlists_error_once': '/api/playlists fails once, then succeeds (Retry path)',
    'suggestions_error': '/api/suggestions fails (502)',
    'suggestions_error_once': '/api/suggestions fails once, then succeeds (Retry path)',
    'add_error': 'POST /api/add fails (502)',
    'add_already': 'the song is already present when POST /api/add runs (idempotent)',
    'slow': 'slow network: first suggestions/demo request slower than later ones',
    'long_titles': 'very long playlist, song and artist names',
    'xss': 'hostile HTML/script strings in song title, artist and album',
}
