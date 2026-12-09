# Thin lane: no oracle after disputes falls back to today's gates (#6784)

Part of #6766. Two review findings from #6781/#6782 that bias the live A/B.

- **Decision.** When every kept probe is ruled invalid during the thin step, the lane has no independent oracle. It leaves the thin gate and takes the current lane's review and gates (conformance review before merge), emits `THIN_SKIPPED` with `fallback: no_oracle_after_disputes`, and tags `thin_fallback` the same way. It stays in the thin arm; `no_oracle_rate` counts it with `no_oracle`. This supersedes the #6776 rule that merged on declared checks alone.
- **Not covered.** A dispute ruled invalid later, at the merge gate, leaves the lane thin-gated.
- **Stats.** `escape_rate` (`stats --experiment`) and `stats escapes` keep an unchecked PR that has a known escape (numerator and denominator) and leave an unchecked non-escape out of both.
- **Verify.** With no kept probes, a failing declared check id is labelled `declared check <id>`, not `probe <id>`.
