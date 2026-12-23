# Contributing

Thanks for your interest in PopRecord! Issues and pull requests are welcome.

- **Before a large change**, open an issue to discuss it.
- **Setup**: Node.js 24+, `npm install`, `npm run dev` (see the README).
- **Checks** (run by the CI on every pull request): `npm run typecheck`, `npm test`,
  `npm run build`, `npm run i18n:check`, `npx prettier --check .`.
- **Style**: Prettier for TypeScript (`npm run format`); code, comments and docs in English. The
  interface texts are written in French in the code (`tr("…")`) and translated in
  `apps/web/src/i18n/en.ts`; `npm run i18n:check` lists any text without English (the CI runs it).
- **No media and no personal data in the repository**: no audio, no video, no names of real
  people, no song titles, no domains or IP addresses of real deployments. Songs, takes and mixes
  live in the server's data folder. Only exception: the MIT-licensed piano samples of the starting
  note (`apps/web/public/piano`, made by `tools/piano_notes.py`).
- **Server**: no runtime dependencies (Node built-ins only). Keep it that way unless there is a
  strong reason.
- **Specs**: `specs/` describes the data model, the audio timing and the tools; update it with
  the code.

By contributing, you agree that your contribution is licensed under the AGPL-3.0-or-later.
