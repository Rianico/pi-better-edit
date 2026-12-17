## Issues & triage

Issues and specs live as GitHub issues (`gh` CLI); see `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`.

## Domain docs

`GLOSSARY.md` (ubiquitous language), `docs/adr/` (architecture decisions), and `docs/spec/content-addressed-line-identity-mvcc.md` (MVCC spec); see `docs/agents/domain.md`.

## Model-facing surfaces

The tool schema is a cheap surface (re-read every session, no compiled client): adding or removing a field is MINOR at most — never `!`. Two things stay expensive: **recorded history** (renderers keep tolerating old transcript shapes) and **pinned removals** (a deleted field needs a test asserting rejection). See `docs/adr/0003-tool-payload-contracts-read-and-edit.md`.

## Workflow

Use `pnpm` (never `npm`); lockfile is `pnpm-lock.yaml`. Gate with `pnpm run verify` and `pnpm run audit`. Conventional commits, changelog, and PR format: `CONTRIBUTING.md`.
