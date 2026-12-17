#!/usr/bin/env python3
"""PopRecord command-line client (admin / mixer side), over the HTTP API with the API token.

Settings: POPRECORD_URL and POPRECORD_API_TOKEN (environment, or the repo's .env).
Needs numpy + soundfile for the audio commands.

  poprecord.py projects                                   list songs
  poprecord.py show PROJECT                               voices, tracks, takes, versions, mixes
  poprecord.py create-project SPEC.json                   title, duration_s, pistes, markers, refs, seeds (see specs/03-tools.md)
  poprecord.py add-ref PROJECT FILE --name N [--start S] [--gain DB] [--muted] [--kind K]
  poprecord.py seed PROJECT --singer NAME --piste ID FILE --start S [--label L] [--keep A:B,...] [--validate NOTE]
  poprecord.py pull PROJECT DIR                           latest validated version of every track -> DIR/manifest.json + WAVs
  poprecord.py push-mix PROJECT FILE.wav [--notes TEXT] [--versions ID,...]
  poprecord.py set-beats PROJECT BEATS.json [--per-bar N]    beat map [[t_s, accent], ...] (count-in at the local tempo)
  poprecord.py set-notes PROJECT NOTES.json               {voice id: [[t_s, midi], ...]} (starting-note cue)
  poprecord.py singers SINGERS.json                       [{name, color}] (create, or set the colour)
  poprecord.py patch-ref PROJECT REF [--name N] [--kind K] [--gain DB] [--muted 0|1]
"""
import argparse, json, os, sys, urllib.parse, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def env(name, default=None):
    if os.environ.get(name):
        return os.environ[name]
    f = ROOT / '.env'
    if f.exists():
        for line in f.read_text().splitlines():
            if line.strip().startswith(name + '='):
                return line.split('=', 1)[1].strip().strip('"').strip("'")
    return default


URL = (env('POPRECORD_URL') or 'http://localhost:8080').rstrip('/')
TOKEN = env('POPRECORD_API_TOKEN')


def call(method, path, body=None, data=None, ctype=None, raw=False):
    headers = {'Authorization': f'Bearer {TOKEN}'}
    if body is not None:
        data = json.dumps(body).encode(); headers['Content-Type'] = 'application/json'
    elif ctype:
        headers['Content-Type'] = ctype
    req = urllib.request.Request(URL + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            out = r.read()
    except urllib.error.HTTPError as e:
        msg = e.read().decode(errors='replace')
        raise SystemExit(f'{method} {path}: {e.code} {msg}')
    return out if raw else json.loads(out or b'{}')


def q(**kw):
    return urllib.parse.urlencode({k: v for k, v in kw.items() if v is not None})


# ---------- audio ----------
def wav24_mono(x, rate):
    """float mono array -> WAV bytes (PCM 24-bit)"""
    import numpy as np
    x = np.clip(np.asarray(x, dtype=np.float64), -1, 1)
    i = np.round(np.where(x < 0, x * 0x800000, x * 0x7fffff)).astype(np.int64) & 0xffffff
    b = np.stack([i & 0xff, (i >> 8) & 0xff, (i >> 16) & 0xff], 1).astype(np.uint8).tobytes()
    import struct
    head = b'RIFF' + struct.pack('<I', 36 + len(b)) + b'WAVE' + b'fmt ' + struct.pack('<IHHIIHH', 16, 1, 1, rate, rate * 3, 3, 24) + b'data' + struct.pack('<I', len(b))
    return head + b


def load_mono(path, rate):
    import numpy as np, soundfile as sf
    y, sr = sf.read(str(path), always_2d=True)
    y = y.mean(1)
    if sr != rate:
        import librosa
        y = librosa.resample(y, orig_sr=sr, target_sr=rate, res_type='soxr_hq')
    return y


def render_comp(take, start_frame, segments, frames, rate):
    """same as the app's renderComp for one take: 6 ms fades on free edges"""
    import numpy as np
    out = np.zeros(frames)
    E = int(round(.006 * rate))
    for a, b in segments:
        a, b = max(0, a), min(frames, b)
        for f0 in range(a, b, 1 << 20):
            f1 = min(b, f0 + (1 << 20)); f = np.arange(f0, f1); k = f - start_frame
            ok = (k >= 0) & (k < len(take)); g = np.ones(len(f))
            g = np.minimum(g, (f - a) / E); g = np.minimum(g, (b - f) / E)
            out[f[ok]] += take[k[ok]] * g[ok]
    return out


# ---------- commands ----------
def project(pid):
    return call('GET', f'/api/projects/{pid}')


def cmd_projects(a):
    for p in call('GET', '/api/projects')['projects']:
        print(f"{p['id']}  {p['title']}  ({p['frames'] / p['sampleRate']:.1f} s, {p['tracks']} tracks, mix v{p['lastMix']})")


def cmd_show(a):
    d = project(a.project); p = d['project']; rate = p['sampleRate']
    names = {x['id']: x['name'] for x in p['meta']['pistes']}
    print(f"{p['title']}  {p['frames'] / rate:.2f} s @ {rate}")
    print('voices:', ', '.join(f"{k}={v}" for k, v in names.items()))
    for r in d['refs']:
        print(f"  ref {r['id']}  {r['name']}  start {r['startFrame'] / rate:.3f} s  {r['frames'] / rate:.1f} s  {r['gainDb']:+.0f} dB{' muted' if r['muted'] else ''}")
    for t in d['tracks']:
        v = t['versions'][-1] if t['versions'] else None
        print(f"  track {t['id']}  {names.get(t['piste'], t['piste'])}{' (' + t['label'] + ')' if t['label'] else ''} — {t['singer']['name']}"
              f"  takes {len(t['takes'] or [])}  validated {('v%d' % v['n']) if v else '-'}{' (changed since)' if v and t['updatedAt'] > v['createdAt'] else ''}")
    for m in d['mixes']:
        print(f"  mix v{m['n']}  {m['id']}  {m['notes'][:60]}")


def cmd_add_ref(a):
    d = project(a.project); rate = d['project']['sampleRate']
    data = Path(a.file).read_bytes()
    r = call('POST', f"/api/projects/{a.project}/refs?" + q(name=a.name, kind=a.kind, startFrame=round(a.start * rate), gainDb=a.gain,
                                                            muted='1' if a.muted else None, sort=a.sort), data=data, ctype='audio/wav')
    print('ref', r['ref']['id'], r['ref']['name'])


def singer_id(name):
    return call('POST', '/api/singers', {'name': name})['singer']['id']


def seed(pid, rate, frames, singer, piste, file, start_s, label='', keep=None, validate=None):
    """an existing recording -> a track of `singer` with one take at `start_s` (project seconds of the file's start),
    a comp over `keep` ranges (project seconds), and optionally a validated version"""
    sid = singer_id(singer)
    t = call('POST', f'/api/projects/{pid}/tracks', {'piste': piste, 'singerId': sid, 'label': label})['track']
    x = load_mono(file, rate); sf0 = round(start_s * rate)
    k = call('POST', f"/api/tracks/{t['id']}/takes?" + q(startFrame=sf0, source='seed', label=Path(file).stem[:60]),
             data=wav24_mono(x, rate), ctype='audio/wav')['take']
    ranges = [(round(s * rate), round(e * rate)) for s, e in (keep or [(max(0, start_s), start_s + len(x) / rate)])]
    comp = {'fadeMs': 20, 'segments': [{'take': k['id'], 'start': max(0, s), 'end': min(frames, e)} for s, e in ranges]}
    call('PATCH', f"/api/tracks/{t['id']}", {'comp': comp})
    if validate is not None:
        y = render_comp(x, sf0, ranges, frames, rate)
        call('POST', f"/api/tracks/{t['id']}/versions?" + q(note=validate), data=wav24_mono(y, rate), ctype='audio/wav')
    print(f"seeded {singer} / {piste}{' (' + label + ')' if label else ''}: track {t['id']}, take {k['id']}")
    return t['id']


def parse_keep(s):
    return [tuple(float(v) for v in part.split(':')) for part in s.split(',')] if s else None


def cmd_seed(a):
    d = project(a.project); p = d['project']
    seed(a.project, p['sampleRate'], p['frames'], a.singer, a.piste, a.file, a.start, a.label or '', parse_keep(a.keep), a.validate)


def cmd_create_project(a):
    """SPEC.json: {title, sample_rate?, duration_s, pistes:[{id,name,guide?}], markers:[{t,label}], bpm?, beats_per_bar?, beat_s?,
    refs:[{file,name,start_s?,gain_db?,muted?,kind?}], seeds:[{singer,piste,file,start_s,label?,keep?:[[a,b]],validate?}],
    mixes:[{file,notes}]}; relative paths are from the spec's folder"""
    spec_path = Path(a.spec); spec = json.loads(spec_path.read_text()); base = spec_path.parent
    rate = spec.get('sample_rate', 48000); frames = round(spec['duration_s'] * rate)
    meta = {'pistes': [{k: v for k, v in x.items() if k != 'notes'} | ({'notes': [[round(t * rate), int(m)] for t, m in x['notes']]} if x.get('notes') else {})
                       for x in spec['pistes']], 'markers': [{'frame': round(m['t'] * rate), 'label': m['label']} for m in spec.get('markers', [])]}
    if spec.get('bpm'):
        meta.update(bpm=spec['bpm'], beatsPerBar=spec.get('beats_per_bar', 4), beatFrame=round(spec.get('beat_s', 0) * rate))
    if spec.get('beats'):
        meta.update(beats=[{'frame': round(t * rate), 'acc': bool(a)} for t, a in spec['beats']], beatsPerBar=spec.get('beats_per_bar', 4))
    p = call('POST', '/api/projects', {'title': spec['title'], 'sampleRate': rate, 'frames': frames, 'meta': meta})['project']
    pid = p['id']; print('project', pid, p['title'])
    ref_ids = {}
    for i, r in enumerate(spec.get('refs', [])):
        out = call('POST', f"/api/projects/{pid}/refs?" + q(name=r['name'], kind=r.get('kind', 'guide'), startFrame=round(r.get('start_s', 0) * rate),
                                                           gainDb=r.get('gain_db', 0), muted='1' if r.get('muted') else None, sort=i),
                   data=(base / r['file']).read_bytes(), ctype='audio/wav')['ref']
        ref_ids[r['name']] = out['id']; print('  ref', out['id'], r['name'])
    if any('guide_ref' in x for x in spec['pistes']):
        for x in meta['pistes']:
            if 'guide_ref' in x:
                x['guide'] = ref_ids.get(x.pop('guide_ref'), '')
        call('PATCH', f'/api/projects/{pid}', {'meta': meta})
    for s in spec.get('seeds', []):
        seed(pid, rate, frames, s['singer'], s['piste'], base / s['file'], s['start_s'], s.get('label', ''),
             [tuple(k) for k in s['keep']] if s.get('keep') else None, s.get('validate'))
    for m in spec.get('mixes', []):
        r = call('POST', f"/api/projects/{pid}/mixes?" + q(notes=m.get('notes', '')), data=(base / m['file']).read_bytes(), ctype='audio/wav')
        print('  mix v%d' % r['mix']['n'])
    print(pid)


def cmd_pull(a):
    """latest validated version of each track -> DIR (WAVs + manifest.json for the mixer)"""
    d = project(a.project); p = d['project']; out = Path(a.dir); out.mkdir(parents=True, exist_ok=True)
    names = {x['id']: x['name'] for x in p['meta']['pistes']}
    man = {'project': p, 'tracks': [], 'refs': d['refs'], 'mixes': d['mixes']}
    for t in d['tracks']:
        if not t['versions']:
            continue
        v = t['versions'][-1]; f = out / f"{v['id']}.wav"
        if not f.exists():
            f.write_bytes(call('GET', v['url'], raw=True))
        man['tracks'].append({'track': t['id'], 'version': v['id'], 'n': v['n'], 'singer': t['singer']['name'], 'piste': t['piste'],
                              'piste_name': names.get(t['piste'], t['piste']), 'label': t['label'], 'note': v['note'],
                              'file': f.name, 'validated_at': v['createdAt'], 'changed_since': t['updatedAt'] > v['createdAt']})
        print(f"  {t['singer']['name']:12s} {names.get(t['piste'], t['piste'])}{' (' + t['label'] + ')' if t['label'] else ''}  v{v['n']}  {f.name}")
    (out / 'manifest.json').write_text(json.dumps(man, indent=2, ensure_ascii=False))
    print(f"{len(man['tracks'])} validated tracks -> {out}/manifest.json")


def cmd_set_beats(a):
    d = project(a.project); p = d['project']; rate = p['sampleRate']; meta = p['meta']
    beats = json.loads(Path(a.file).read_text())
    meta['beats'] = [{'frame': round(t * rate), 'acc': bool(acc)} for t, acc in beats]
    meta['beatsPerBar'] = a.per_bar
    call('PATCH', f'/api/projects/{a.project}', {'meta': meta})
    print(f"{len(beats)} beats, {beats[0][0]:.2f} .. {beats[-1][0]:.2f} s, {a.per_bar} per bar")


def cmd_set_notes(a):
    d = project(a.project); p = d['project']; rate = p['sampleRate']; meta = p['meta']
    notes = json.loads(Path(a.file).read_text())
    for x in meta['pistes']:
        if x['id'] in notes:
            x['notes'] = [[round(t * rate), int(m)] for t, m in notes[x['id']]]
            print(f"{x['id']}: {len(x['notes'])} notes")
    call('PATCH', f'/api/projects/{a.project}', {'meta': meta})


def cmd_singers(a):
    for s in json.loads(Path(a.file).read_text()):
        r = call('POST', '/api/singers', {'name': s['name'], 'color': s.get('color')})['singer']
        print(f"{r['name']:12s} {r['color']}")


def cmd_patch_ref(a):
    body = {k: v for k, v in (('name', a.name), ('kind', a.kind), ('gainDb', a.gain)) if v is not None}
    if a.muted is not None:
        body['muted'] = a.muted == '1'
    r = call('PATCH', f'/api/refs/{a.ref}', body)['ref']
    print(r['id'], r['name'], r['kind'], r['gainDb'], 'muted' if r['muted'] else '')


def cmd_push_mix(a):
    r = call('POST', f"/api/projects/{a.project}/mixes?" + q(notes=a.notes or '', versions=a.versions or ''),
             data=Path(a.file).read_bytes(), ctype='audio/wav')
    print('mix v%d' % r['mix']['n'], r['mix']['id'])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest='cmd', required=True)
    sp.add_parser('projects').set_defaults(f=cmd_projects)
    s = sp.add_parser('show'); s.add_argument('project'); s.set_defaults(f=cmd_show)
    s = sp.add_parser('create-project'); s.add_argument('spec'); s.set_defaults(f=cmd_create_project)
    s = sp.add_parser('add-ref'); s.add_argument('project'); s.add_argument('file'); s.add_argument('--name', required=True)
    s.add_argument('--start', type=float, default=0); s.add_argument('--gain', type=float, default=0); s.add_argument('--muted', action='store_true')
    s.add_argument('--kind', default='guide'); s.add_argument('--sort', type=int, default=0); s.set_defaults(f=cmd_add_ref)
    s = sp.add_parser('seed'); s.add_argument('project'); s.add_argument('file'); s.add_argument('--singer', required=True)
    s.add_argument('--piste', required=True); s.add_argument('--start', type=float, required=True); s.add_argument('--label')
    s.add_argument('--keep'); s.add_argument('--validate'); s.set_defaults(f=cmd_seed)
    s = sp.add_parser('pull'); s.add_argument('project'); s.add_argument('dir'); s.set_defaults(f=cmd_pull)
    s = sp.add_parser('push-mix'); s.add_argument('project'); s.add_argument('file'); s.add_argument('--notes')
    s.add_argument('--versions'); s.set_defaults(f=cmd_push_mix)
    s = sp.add_parser('set-notes'); s.add_argument('project'); s.add_argument('file'); s.set_defaults(f=cmd_set_notes)
    s = sp.add_parser('singers'); s.add_argument('file'); s.set_defaults(f=cmd_singers)
    s = sp.add_parser('patch-ref'); s.add_argument('project'); s.add_argument('ref'); s.add_argument('--name'); s.add_argument('--kind')
    s.add_argument('--gain', type=float); s.add_argument('--muted', choices=['0', '1']); s.set_defaults(f=cmd_patch_ref)
    s = sp.add_parser('set-beats'); s.add_argument('project'); s.add_argument('file'); s.add_argument('--per-bar', type=int, default=4)
    s.set_defaults(f=cmd_set_beats)
    a = ap.parse_args()
    if not TOKEN:
        raise SystemExit('POPRECORD_API_TOKEN missing (.env)')
    a.f(a)


if __name__ == '__main__':
    main()
