# Lifecycle Events

ForgeDock emits a small, versioned stream of lifecycle events for outside consumers (dashboards, chat bots, audit logs). It
is derived from the records the engine already produces (the run log and `docs/TELEMETRY.md` inputs): deterministic, no model
call, no consumer required. With no configuration the events go only to a local JSONL file.

## Envelope (v1)

```json
{"schema":"forgedock.event","v":1,"id":"1793012345-9f2c1ab04d7e","type":"pr.merged","ts":"2026-10-26T12:00:00Z","repo":"o/r","issue":9,"pr":40,"run":"core_9_1793012000","cost_usd":0.75,"wall_ms":90000,"data":{"milestone":"m1","code":"ok"}}
```

| Key | Meaning |
|-----|---------|
| `schema` | Always `forgedock.event`. |
| `v` | Schema version (integer). Adding an event type or an optional key keeps `v`; renaming or removing one, or changing a meaning, bumps it. |
| `id` | Unique per event; consumers de-duplicate on it. |
| `type` | One of the types below. |
| `ts` | UTC, second precision. |
| `repo`, `issue`, `pr`, `run` | `owner/name`, issue number, PR number, run id; `null` when not known. |
| `cost_usd`, `wall_ms` | Present on `pr.merged`: the lane's total model spend (sum of every phase attempt's `cost_usd_delta`, else `cost_usd`) and the engine process wall time. |
| `data` | The type's keys (below); a key with no value is omitted. Strings are capped at 200 characters. |

## Event types

| Type | When | `data` |
|------|------|--------|
| `lane.picked_up` | A core lane starts an issue. | `lane`, `path` |
| `contract.frozen` | The lane's contract is frozen. | `hash`, `requirements`, `deferred`, `derived` |
| `pr.opened` | The lane opens its PR (`pr` is set). | none |
| `pr.merged` | The run ends `merged` (`pr`, `cost_usd`, `wall_ms` set). | `milestone`, `code` |
| `probe.passed` / `probe.failed` | A declared acceptance probe is recorded (`forgedock probe`, batch sweep). | `detail`, `fix` |
| `release.promoted` | A probed fix reached the default branch (`forgedock probe` sweep: a recorded pass or fail, so once per fix, only for issues declaring `forge-probe`). | `fix`, `default_branch` |
| `regression.detected` | A windowed post-deploy check failed and filed a regression issue (`forgedock probe --due`, daemon timer; `issue` is the monitored follow-up). | `subject`, `metric`, `detail` |
| `experiment.verdict` | `forgedock stats --experiment <id> --emit-event` found targets `met` or `missed` (`inconclusive` is not emitted; plain `stats` never emits). | `experiment`, `verdict`, `detail` |
| `northstar.verdict` | The North Star gate (#6368) judged an issue at pre-filter admission. | `verdict`, `gate`, `clause`, `held` |
| `watch.dead` | An `issue-watch` heartbeat is older than 3 passes: the process is gone (`forgedock issue-watch watchdog` or `forgedock status`; once per dead heartbeat). | `watch`, `repo`, `reason`, `age_s` |

## Run-log events: thin lane (`lean.lane_mode: thin`, #6766)

These are records of the per-issue run log (`~/.forge/runs/`), not lifecycle events; they appear only for a lane that took the thin path. With `lean.lane_mode` unset none is written.

| Event | When | Keys |
|-------|------|------|
| `THIN_SKIPPED` | `lane_mode` is `thin` but this lane takes the current path. | `fallback` (#6784, `no_oracle_after_disputes`: every kept probe ruled invalid; today's gates run) or `reasons`: any of `plan_only`, `frozen`, `resumed`, `salvaged`, `recover`, `split`, `risk_path`, `no_command_runner` |
| `THIN_CONFLICT` | `verify.probes` is on as well; thin wins, `verify.probes` applies only after a fallback. | `with`, `mode` |
| `THIN_START` | The tester and the builder start in parallel. | `tester_model` |
| `THIN_TESTER` | The tester session ended (its cost is also a `PHASE_ATTEMPT_USAGE` with phase `tester`, trigger `thin_tester`). | `probes` (written), `cost_usd`, `ms`, `restored` (true: the probes came from the `FORGE:THIN_PROBES` comment of an earlier run and the tester did not run), `error` (a tester failure is no oracle, never a lane failure) |
| `THIN_PROBES_FILTERED` | The keep filter ran every probe on the base tree. | `written`, `kept` (ids), `dropped` ({id: reason}; reasons in `DROP_REASONS`), `restored` (true: the earlier run's decision, no base-tree run) |
| `THIN_NO_ORACLE` | No probe survived (or the author is untrusted, #6756). The lane runs today's gates and never merges ungated. | `reason` (`no_probes`, `none_failed_on_base`, `tester_error`, `untrusted_author`), `dropped` |
| `THIN_ROUND` | One probe and declared-check run on the builder's tree. | `round`, `passed`, `failing` (probe ids and `checkN`), `disputed` |
| `THIN_RESUME` | The same builder session was resumed with the failures (a `thin_probe` attempt, no ceiling, no implement turn budget). | `round`, `committed`, `new_disputes` |
| `THIN_RECHECK` | The kept probes and declared checks ran again at a head that moved (base-sync, CI fix round). | `probes`, `failing` |
| `THIN_PROBE_TAMPERED` | A kept probe's script on disk (inside the builder's worktree on a remote lane) differed from, or was missing against, the copy the tester wrote; the held copy was written back before the probe ran (#6790). | `probe`, `missing` |
| `THIN_STOP` | The stuck detector ended the loop. | `reason` (`all_pass`, `all_disputed` (only without an adjudicator), `no_new_best`, `no_commit_no_dispute`, `no_ruling`), `rounds`, `passed`, `failing`, `failing_kind` (`probe`, `check`, `mixed`, `none`: what the failing set is made of, #6933), `disputed` |
| `THIN_CONTRACT_INVALID` | The probes passed but the contract derived from the diff does not validate; the lane falls back to today's gates (`thin_fallback: contract_invalid`, #6766). | `problems` (the validator's reasons) |
| `THIN_ADJUDICATED` | A fresh adjudicator session ruled on one disputed probe, or (#6933) on one disputed declared check (`DISPUTE checkN`: is its failure caused by the change?) (cost: a `tester` / `thin_tester` `PHASE_ATTEMPT_USAGE`, counted in `tester_usd`). | `probe` or `check` + `command`, `ruling` (`valid`: back to the builder; `invalid`: a probe is dropped from the gate, a check is ruled unrelated and no longer charged to the lane (CI still runs it); `null`: no parseable ruling, the lane ends `thin.disputed`), `reason` |
| `THIN_CHECK_FLAKY` | A declared check red on the lane head passed when run once more on the same head; it is not charged to the lane (#6933). | `commands` |
| `THIN_GATE_RESUME` | The merge gate resumed the same builder session with a probe that is red at the merge head. | `committed`, `new_disputes`, `failing` |
| `THIN_MERGE_GATE` | The merge gate ran just before `gh pr merge`. | `head`, `reran` (false: the probes already ran on this head), `result` (`unchanged`, `green`, `fixed`: the builder committed and CI runs again, `red`: `thin.probe_red`, `no_ruling`: `thin.disputed`), `stop`, `failing` |
| `THIN_RESTORE_DISCARDED` | A relaunched thin lane found a FORGE:THIN_PROBES artifact written for different issue text (or with no issue hash) and ran the tester again (#6776). | `reason` (`issue_text_changed`), `artifact_issue`, `issue` |

The thin lane's probes are also a run artifact on the issue: a `<!-- FORGE:THIN_PROBES v1 -->` comment (one comment per `part=i/N` when it would exceed GitHub's size limit), edited in place, holding every probe's manifest entry and code, the kept ids, the dropped ids with reasons, the disputes and rulings, and once the lane ends its rounds and stop reason. It is linked from the PR body. A relaunched fresh lane rebuilds its probes from it (trusted authors only) and does not run the tester again. Probes are never committed to the target repository.

`RUN_TERMINAL` and `MERGE_LEDGER` carry `issue_class` (the first `type:*` label, else `unclassified`; on every lane) and, for a lane that ran a thin step, `thin_fallback` (`null`, `no_oracle`, `no_oracle_after_disputes`, `not_fixed`, `no_commit`, `risk_path`, `contract_invalid`), `thin_probes_kept`, `thin_rounds`, `thin_stop`, `thin_disputes` (disputes the builder raised), `thin_merge_gate` (`null`, or the last `THIN_MERGE_GATE` result), `tester_usd` (tester and adjudicator sessions) and `tester_ms`. `RUN_TERMINAL.lane_mode` is `thin` for such a lane, else `current`. `CONTRACT_FROZEN.derived` is `thin` for the contract a thin lane derives from its diff and probes.

## Local sink

One JSON object per line, appended to `~/.forge/events/<owner>_<repo>.jsonl` (directory override: forge.yaml `events.dir` or
`FORGE_EVENTS_DIR`). The file is a cache of what was emitted on this machine, not a record of truth: GitHub stays the register.

## Webhook (optional)

```yaml
events:
  webhook_url: https://hooks.example.com/forgedock   # https, or http on localhost
  webhook_secret_env: FORGE_EVENTS_SECRET            # NAME of the env var holding the secret (this is the default name)
```

Both the URL and the env var must be set, else nothing is sent. The secret is never read from forge.yaml. Each event is one `POST`
of the envelope JSON with a 5 second timeout, no redirects and no retry; a failed delivery is dropped and never affects the run.

Headers: `X-Forge-Event` (the type), `X-Forge-Timestamp` (unix seconds), `X-Forge-Signature` = `sha256=` + hex
`HMAC-SHA256(secret, "<timestamp>.<raw body>")`. Verify against the raw body and reject old timestamps:

```js
const expected = createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
const ok = timingSafeEqual(Buffer.from(sig.replace(/^sha256=/, ""), "hex"), Buffer.from(expected, "hex"));
```

## Guarantees

- Never fails or slows the run beyond the webhook timeout; `FORGE_EVENTS=off` disables the sink and the webhook.
- Ids, counts, codes and costs only: no issue text, diffs, file contents or secrets.
- Contract test: `bin/engine/events.test.mjs` pins the types, keys and the signature algorithm.
