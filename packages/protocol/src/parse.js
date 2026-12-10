/**
 * FORGE Annotation Protocol v1.0 — parser.
 *
 * parse(commentBody) → Array<ParsedAnnotation>
 *
 * Each ParsedAnnotation has:
 *   type        {string}   annotation type identifier (e.g. "INVESTIGATOR")
 *   raw         {string}   the full text of the annotation (opening tag + body)
 *   body        {string}   Markdown body (everything after the opening tag line)
 *   inlineValue {string|null}  value for inline-value form (§3.4), null otherwise
 *   sentinelState {SentinelState}  complete / partial / interrupted
 *   isReserved  {boolean}  true if type is in the reserved set (§4)
 *   isControl   {boolean}  true if type is a control/error marker (§4.3)
 *   fields      {Object}   key/value pairs extracted from bold-header lines
 *
 * @license MIT
 */

import { RESERVED_TYPES, RESERVED_TYPE_NAMES, SentinelState } from './types.js';
import { unescapeHtmlCommentDelimiters } from './html-comment-escape.js';

// Matches: <!-- FORGE:TYPE --> or <!-- FORGE:TYPE: value -->
// Anchored to require the tag to be the ENTIRE (trimmed) line — a FORGE-tag-shaped
// substring embedded inside other line content (e.g. a **Commits**: field value that
// happens to mention a FORGE tag) is never a structural annotation opener. Every real
// FORGE tag emission (opening tags and sentinel markers alike) occupies its own line;
// this anchor makes "is the whole line" the structural test instead of a bare substring
// search, which previously let field-value text split/corrupt annotations. (forge#1524)
//
// Matched in linear time (#6880, CodeQL js/polynomial-redos): trim the line, check the
// `<!--` / `-->` delimiters, then match the trimmed interior with a regex whose
// quantifiers cannot overlap. Same result as the former single regex
// /^\s*<!--\s*FORGE:([A-Z_]+)(?::\s*(.*?))?\s*-->\s*$/ : [whole, type, value|undefined].
// The old regex's `.` value excluded line terminators (\n, \r, \u2028, \u2029) but its
// surrounding `\s*` allowed them, so a value is valid iff its trimmed form has none.
const TAG_INTERIOR_RE = /^FORGE:([A-Z_]+)(?::([\s\S]*))?$/;
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;
function matchOpeningTag(line) {
  const t = line.trim();
  if (t.length < 7 || !t.startsWith('<!--') || !t.endsWith('-->')) return null;
  const m = t.slice(4, -3).trim().match(TAG_INTERIOR_RE);
  if (!m) return null;
  if (m[2] === undefined) return [line, m[1], undefined];
  const value = m[2].trim();
  return LINE_TERMINATOR_RE.test(value) ? null : [line, m[1], value];
}

// Sentinel suffixes that appear as inline-values in tags that look like opening tags
// but are actually completion/partial markers, e.g. <!-- FORGE:CONTEXT:COMPLETE -->
const SENTINEL_SUFFIXES = new Set(['COMPLETE', 'PARTIAL']);

// Matches bold-key lines: **Key**: value  (used for field extraction)
// Applied to a trimmed line. No `\s*` before the value: that overlap with `(.+)` was
// polynomial (#6880). Same result as /^\*\*([^*]+)\*\*\s*:\s*(.+)$/ (whose `.+`
// excluded line terminators): the trimmed value must be non-empty with none in it.
const BOLD_FIELD_RE = /^\*\*([^*]+)\*\*\s*:([\s\S]+)$/;
function matchBoldField(trimmedLine) {
  const m = trimmedLine.match(BOLD_FIELD_RE);
  if (!m) return null;
  const value = m[2].trim();
  return value && !LINE_TERMINATOR_RE.test(value) ? [trimmedLine, m[1], value] : null;
}

// Generic (unknown-type) sentinel patterns, anchored to a whole line — see
// resolveSentinelState() below for why anchoring matters. (forge#1594)
const GENERIC_COMPLETE_RE = /^\s*<!--\s*[A-Z_:]+:COMPLETE\s*-->\s*$/m;
const GENERIC_PARTIAL_RE = /^\s*<!--\s*[A-Z_:]+:PARTIAL\s*-->\s*$/m;

/**
 * Determine sentinel state for an annotation body given its type definition.
 *
 * @param {string} body
 * @param {object|undefined} typeDef
 * @returns {SentinelState}
 */
function resolveSentinelState(body, typeDef) {
  if (!typeDef) {
    // Unknown type — look for generic sentinel patterns. Anchored to require the
    // sentinel to occupy its own (trimmed) line — the same structural test as
    // matchOpeningTag() above. A field value that merely *mentions* sentinel-shaped
    // text (e.g. **Commits**: ... <!-- FORGE:BUILDER:COMPLETE -->) must not be
    // able to spoof completion; only a sentinel on its own line is real. (forge#1594)
    if (GENERIC_COMPLETE_RE.test(body)) return SentinelState.COMPLETE;
    if (GENERIC_PARTIAL_RE.test(body)) return SentinelState.PARTIAL;
    return SentinelState.INTERRUPTED;
  }

  if (typeDef.controlMarker) {
    // Control markers carry no body; their presence is the signal — treat as complete
    return SentinelState.COMPLETE;
  }

  if (!typeDef.completionSentinel) {
    // Types without a defined sentinel (CONTRACT, REVIEWER, TRAJECTORY) are
    // always treated as complete once they exist — there is no incompleteness signal.
    return SentinelState.COMPLETE;
  }

  // Anchored to a whole line (with the `m` flag so `^`/`$` match at every line
  // boundary within body, not just start/end of the whole string) — a real
  // sentinel always occupies its own line (see emit.js, which always emits it
  // that way). This is the sentinel-detection mirror of the matchOpeningTag()
  // anchor above: an unanchored substring test previously let a field value
  // that merely *contains* the sentinel text (e.g. a **Commits** message quoting
  // it) spoof completion for an annotation that was never actually completed.
  // (forge#1594 — inverse of the #1524 opening-tag anchor gap)
  const completionPattern = new RegExp(
    `^\\s*<!--\\s*${escapeRegExp(typeDef.completionSentinel)}\\s*-->\\s*$`,
    'm',
  );
  if (completionPattern.test(body)) return SentinelState.COMPLETE;

  if (typeDef.partialSentinel) {
    const partialPattern = new RegExp(
      `^\\s*<!--\\s*${escapeRegExp(typeDef.partialSentinel)}\\s*-->\\s*$`,
      'm',
    );
    if (partialPattern.test(body)) return SentinelState.PARTIAL;
  }

  return SentinelState.INTERRUPTED;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Reverse the HTML entity escapes applied by emit()'s sanitizeFieldValue().
 *
 * emit() escapes "&" first, then three HTML comment delimiter sequences, to
 * protect GitHub's renderer from comment injection AND to keep the encoding
 * injective (reversible for every input, not just delimiter-free ones):
 *   0. `&`     → `&amp;`      (forge#2137 — must run first on encode)
 *   1. `<!--`  → `&lt;!--`   (forge#1638)
 *   2. `--!>`  → `--!&gt;`   (forge#1594)
 *   3. `-->`   → `--&gt;`    (forge#1594)
 *
 * parse() must apply the exact inverse, in reverse order, so that
 * round-tripping through emit → parse is lossless. Unescape order:
 * `--!&gt;` before `--&gt;` (most-specific first) to avoid the `!` being left
 * dangling by an overly-greedy `--&gt;` pass; `&lt;!--` can run in any order
 * relative to those two. The `&amp;` → `&` unescape MUST run LAST — doing it
 * first (or interleaved) would corrupt the `&` that is part of a freshly
 * restored `<!--`/`-->`/`--!>` sequence. Running "&" first on encode and last
 * on decode is what makes the scheme injective: any pre-existing entity-like
 * text in the original value (e.g. `&lt;!--` or `<!--&gt;`) is doubly-escaped
 * at encode time and can never collide with the single-escaped form produced
 * by a real delimiter (forge#2137; forge#1662). Delegated to the shared
 * `unescapeHtmlCommentDelimiters()` helper (forge#2225) so this scheme has a
 * single implementation shared with `bin/engine/state.mjs`.
 *
 * @param {string} raw
 * @returns {string}
 */
function unescapeFieldValue(raw) {
  return unescapeHtmlCommentDelimiters(raw);
}

/**
 * Extract **Key**: value fields from an annotation body.
 *
 * @param {string} body
 * @returns {Object.<string,string>}
 */
function extractFields(body) {
  const fields = {};
  for (const line of body.split('\n')) {
    const m = matchBoldField(line.trim());
    if (m) {
      fields[unescapeFieldValue(m[1].trim())] = unescapeFieldValue(m[2].trim());
    }
  }
  return fields;
}

/**
 * Parse all FORGE annotations from a comment body.
 *
 * Spec §3.1: an annotation ends at the next <!-- FORGE: tag or end of comment.
 * Spec §3.4: inline-value form — value is extracted directly from the tag.
 * Spec §7.2.4: unknown types are tolerated; never throw on them.
 *
 * @param {string} commentBody
 * @returns {Array<import('./index.js').ParsedAnnotation>}
 */
export function parse(commentBody) {
  if (typeof commentBody !== 'string') {
    throw new TypeError(`parse() expects a string, got ${typeof commentBody}`);
  }

  const lines = commentBody.split('\n');
  const annotations = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const tagMatch = matchOpeningTag(line);

    if (!tagMatch) {
      i++;
      continue;
    }

    const type = tagMatch[1];
    const rawInlineValue = tagMatch[2] !== undefined ? tagMatch[2].trim() : null;
    const typeDefForTag = RESERVED_TYPES[type];

    // Sentinel lines like <!-- FORGE:CONTEXT:COMPLETE --> match the opening tag regex
    // because the regex captures "CONTEXT" as type and "COMPLETE" as inlineValue.
    // These are NOT new annotations — they are closing markers and must stay in
    // the preceding annotation's body. The inner body-accumulation loop handles
    // this by including such lines rather than breaking on them. However, if a
    // sentinel line appears at the very beginning (before any annotation), skip it.
    //
    // Exception: types that declare inlineValue: true (KNOWLEDGE_GIST, MILESTONE_INDEX,
    // PRIOR_GIST) use COMPLETE/PARTIAL as legitimate inline values, not sentinel markers
    // — e.g. <!-- FORGE:PRIOR_GIST: COMPLETE --> is a real annotation whose value is the
    // string "COMPLETE". Only guess "sentinel" for types that don't use inline-value form
    // (typeDefForTag?.inlineValue is false/undefined for all of those, including unknown
    // types where typeDefForTag itself is undefined). (forge#1526)
    if (
      rawInlineValue !== null &&
      SENTINEL_SUFFIXES.has(rawInlineValue) &&
      !typeDefForTag?.inlineValue
    ) {
      i++;
      continue;
    }

    const inlineValue = rawInlineValue !== null ? unescapeFieldValue(rawInlineValue) : null;
    const typeDef = typeDefForTag;
    const isControl = typeDef?.controlMarker === true;
    const isReserved = RESERVED_TYPE_NAMES.has(type);

    // Collect body lines until the next true annotation opening tag or end of comment.
    // Sentinel lines like <!-- FORGE:CONTEXT:COMPLETE --> match matchOpeningTag() but are
    // closing markers, not new annotation openings — include them in the body.
    const bodyLines = [];
    let j = i + 1;
    while (j < lines.length) {
      const bodyLineMatch = matchOpeningTag(lines[j]);
      if (bodyLineMatch) {
        const bodyLineType = bodyLineMatch[1];
        const bodyLineInlineValue = bodyLineMatch[2] !== undefined ? bodyLineMatch[2].trim() : null;
        const bodyLineTypeDef = RESERVED_TYPES[bodyLineType];
        // Sentinel-like tags (COMPLETE/PARTIAL inline value) → include in body, don't break.
        // Exception: if bodyLineType is an inline-value type (KNOWLEDGE_GIST, MILESTONE_INDEX,
        // PRIOR_GIST), COMPLETE/PARTIAL is a genuine inline value for a NEW annotation, not a
        // sentinel — fall through to "True opening tag" below so it starts its own annotation
        // instead of being folded into the preceding one's body. (forge#1526)
        if (
          bodyLineInlineValue !== null &&
          SENTINEL_SUFFIXES.has(bodyLineInlineValue) &&
          !bodyLineTypeDef?.inlineValue
        ) {
          bodyLines.push(lines[j]);
          j++;
          continue;
        }
        // True opening tag → end this annotation's body
        break;
      }
      bodyLines.push(lines[j]);
      j++;
    }

    const body = bodyLines.join('\n');
    const raw = line + (body.length > 0 ? '\n' + body : '');
    const sentinelState = resolveSentinelState(body, typeDef);
    const fields = inlineValue !== null ? {} : extractFields(body);

    annotations.push({
      type,
      raw,
      body,
      inlineValue,
      sentinelState,
      isReserved,
      isControl,
      fields,
    });

    i = j;
  }

  return annotations;
}
