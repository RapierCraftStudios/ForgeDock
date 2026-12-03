# `forgedock stats export`: dataset schema

```
forgedock stats export --out DIR [--repo owner/repo] [--since YYYY-MM-DD] [--anonymize] [--no-local]
```

Writes `prs.jsonl`, `issues.jsonl`, `runs.jsonl` and `releases.jsonl` into `DIR`: one JSON object per line, sorted, so the same
GitHub state gives the same bytes. Every row has `schema_version` (currently `1`); a breaking change to a table bumps it.

## Sources

- **prs, issues:** GraphQL `search` over created-date windows. A window the search reports as over GitHub's 1,000-result cap is split
  in half until it fits; page-based REST listing is never used. A one-second window still over the cap is reported on stderr.
- **runs:** trusted `<!-- FORGE:TELEMETRY v1 -->` comments on GitHub (same trust rule as `forgedock stats`). `~/.forge/runs` is an optional
  cache that only adds runs GitHub has no record of (`source: "local"`); `--no-local` skips it. A machine with only GitHub access
  produces the same `source: "github"` rows.
- **releases:** GitHub releases (GraphQL, cursor-paged).

## Tables

| table | fields |
|---|---|
| `prs` | `repo`, `number`, `created`, `merged`, `closed`, `state`, `base`, `head`, `size {additions, deletions, files}`, `linked_issues[]`, `run` (run id of a linked issue), `title`, `body`, `author` |
| `issues` | `repo`, `number`, `created`, `closed`, `state`, `state_reason`, `labels[]` (type and origin labels included), `origin` (parsed `FORGE:ORIGIN` record or null), `run`, `title`, `body`, `author` |
| `runs` | `repo`, `issue`, `run`, `source` (`github`\|`local`), `version`, `version_missing`, `flags[]`, `outcome`, `code`, `needs_human`, `tokens {output, cache_read}`, `cost_usd`, `phases {id: {attempts, ms, usd}}`, `start`, `end`, `wall_ms` |
| `releases` | `repo`, `tag`, `version`, `tag_time`, `prerelease`, `name` |

All tables also carry `schema_version`. Timestamps are ISO 8601 UTC.

## Flags

Rows are flagged, never dropped. `runs.flags` may hold `version_missing` (no ForgeDock version recorded, `version` is null),
`local_only` (no GitHub record), `unfinished` (no terminal event) and `no_usage` (no token usage recorded).

## `--anonymize`

`title` and `body` become `title_hash` and `body_hash` (`sha256:<hex>`), release `name` is hashed, and `author` is dropped. Labels,
numbers, timestamps, branch names and run data are kept. Hashes are unsalted: equal text gives an equal hash, so short or guessable
text can be confirmed by guessing. Branch names can contain words from a title; review them before publishing.
