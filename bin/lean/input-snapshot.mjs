/**
 * #6420: the lane's input as it was at RUN_START, for leak-free training data. Built from the issue read the lane
 * already makes (no extra GitHub call); engine markup is cut with the shared noComments stripper (render.mjs).
 */
import { createHash } from "node:crypto";
import { noComments } from "./render.mjs";

export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_BODY_MAX_BYTES = 64 * 1024;

const strip = (s) => noComments(s).replace(/\r\n/g, "\n").trim();

/** Longest prefix of `s` within `max` UTF-8 bytes, never splitting a code point. */
function capBytes(s, max) {
  if (Buffer.byteLength(s) <= max) return s;
  let b = Buffer.from(s).subarray(0, max);
  let t = b.toString("utf8");
  while (t.endsWith("�")) t = t.slice(0, -1);
  return t;
}

/** `gh issue view --json` has no author association: the issue author's own comment carries it, else null. */
function authorAssociation(iss) {
  const login = iss?.author?.login;
  if (!login) return null;
  const c = (iss.comments ?? []).find((x) => x?.author?.login === login && x?.authorAssociation);
  return c?.authorAssociation ?? null;
}

/** @returns the INPUT_SNAPSHOT event record for the issue as read at intake. */
export function buildInputSnapshot(iss) {
  const full = strip(iss?.body);
  const body = capBytes(full, SNAPSHOT_BODY_MAX_BYTES);
  return {
    event: "INPUT_SNAPSHOT",
    snapshot_version: SNAPSHOT_VERSION,
    title: strip(iss?.title),
    body,
    truncated: body !== full,
    body_sha256: createHash("sha256").update(full).digest("hex"),
    labels: (iss?.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean),
    milestone: iss?.milestone?.title ?? null,
    comment_count: (iss?.comments ?? []).length,
    author_association: authorAssociation(iss),
    issue_updated_at: iss?.updatedAt ?? null,
  };
}
