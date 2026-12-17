# Vendored: logicx

`logicx/` is a verbatim copy of the `logicx` package of
[LogicProFormatWriter](https://github.com/jonkubis/LogicProFormatWriter) (MIT, see `logicx/LICENSE`),
commit `9935ca8` (2026-10-29). It writes Logic Pro `ProjectData` from bundled donor seeds made in
Logic Pro 12.0.1. Do not edit it here: `build_logicx.py` wraps it (and swaps its waveform-overview
pass for a faster one at run time). To update, copy the package again from upstream and run
`npm test` (the API test opens the generated project with the package's own reader).
