"""Example main-mix config: a quiet intro sung by two voices, then a big chorus by everyone.
Copy it next to the song's files and adapt the voices, windows, targets and automation."""

EQ_HIGH = [('peak', 350, -2, 1.0), ('peak', 3200, 2, .8), ('hshelf', 9000, 3)]
EQ_LOW = [('peak', 420, -3, 1.2), ('peak', 3000, -1, .8), ('hshelf', 10000, 1.5)]


def track(t, i, n):
    """t: manifest track (singer, piste, label, ...); i/n: index/count among the tracks of that voice"""
    lead = t['piste'] in ('intro_hi', 'chorus_hi') and i == 0
    side = -1 if i % 2 else 1
    return dict(pan=0 if lead else side * (.25 + .1 * (i // 2)), lev=0 if lead else -6, hp=120,
                eq=EQ_HIGH if t['piste'].endswith('_hi') else EQ_LOW, ds=(6500, 7500), lead=lead,
                denoise=t['piste'].startswith('intro_'))


CONFIG = dict(
    section_of_piste={'intro_hi': 'intro', 'intro_lo': 'intro', 'chorus_hi': 'chorus', 'chorus_lo': 'chorus'},
    track=track,
    sections={
        'intro': dict(window=(0.5, 8.0), part_db=-6, lufs=-17.0, width=.6, room=-16, hall=-12),
        'chorus': dict(window=(8.0, 24.0), lufs=-9.0, width=1.15, room=-13, hall=-14, hall_lead=-1,
                       delay=dict(d=.5, fb=.38, auto=[(0, None), (8.0, -22), (24.0, -22), (24.1, None), (30, None)]),
                       doubles=True, crush=-6),
    },
    master=dict(main='chorus', glue_off=-3, glue_ratio=3, glue_att=20, glue_rel=150, mb_off=1.5, ceiling=-1.0),
    outputs={'main': dict()},
)
