#!/usr/bin/env python3
"""python -I tools/mixer/mix.py CONFIG.py PULL_DIR OUT_DIR  — render the main mix (see engine.py)."""
import importlib.util, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import render  # noqa: E402

if len(sys.argv) != 4:
    raise SystemExit(__doc__)
spec = importlib.util.spec_from_file_location('mixconf', sys.argv[1])
conf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(conf)
outs = render(conf.CONFIG, sys.argv[2], sys.argv[3])
print('\n'.join(outs.values()))
