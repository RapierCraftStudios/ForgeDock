# Strip comment markers in classificationOf with noComments (#6815)

Context: CodeQL `js/incomplete-multi-character-sanitization` flagged `classificationOf` in `bin/lean/release-status.mjs`: the single-pass `/<!--[^>]*-->/g` left a residual `<!--` for nested markers such as `<!-<!-- x -->-` and missed markers containing `>`.

Choice:
- `classificationOf` uses `noComments` from `bin/lean/render.mjs`, the shared scanner that leaves no `<!` in its output, instead of a looped regex.

Rejected: repeating the regex until stable (still misses `>` inside a marker and `--!>` closers).
