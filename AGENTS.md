## Agent skills

### Issue tracker

Issues live in GitHub Issues for `sefodotdev/codebattle`; use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default label vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.

### Verification

Before calling UI, lobby, sim, or bot-runtime work done, run the `verify` skill (`.devin/skills/verify/`): `npm test`, `npm run test:py`, then a real browser pass with `playwright-cli`.
