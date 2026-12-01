// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * No-progress detection for conformance fix rounds. NOT a budget: a round that changes the failing set (or touches the files
 * or tests of the failing requirements) continues as before. A round that ends with the same failing ids and the same failure
 * kinds as the round before, while changing none of those requirements' files or tests, is futile: another round would see
 * the same input, so the lane parks at once with the evidence. Pure: no I/O.
 */
import { failureIds } from "./preflight-log.mjs";

/** The set a round is compared by: kinds and ids of its failures. Same signature = same failing requirements, same failure kind. */
export function roundSignature(failures) {
  const list = Array.isArray(failures) ? failures : [];
  const kinds = [...new Set(list.map((f) => String(f?.kind ?? f?.code ?? "")).filter(Boolean))].sort();
  const ids = failureIds(list);
  // findings that name no id are compared by their code, so two different id-less findings never collapse into one
  const bare = ids.length ? [] : [...new Set(list.map((f) => String(f?.code ?? "")).filter(Boolean))].sort();
  return JSON.stringify({ kinds, ids, bare });
}

const pathLike = (t) => /[./]/.test(t) && !/^-/.test(t) && !/^[a-z]+:\/\//i.test(t);

/** Files and tests that belong to the failing ids: deliverables linked to a requirement id, and the path-like words of a failing validate command. */
export function relevantFiles(contract, failures) {
  const ids = new Set(failureIds(failures));
  const files = new Set();
  for (const d of contract?.deliverables ?? []) if (d?.path && (d.requirements ?? []).some((r) => ids.has(String(r)))) files.add(String(d.path));
  for (const v of contract?.validate ?? []) if (ids.has(String(v?.id))) for (const t of String(v.command ?? "").split(/\s+/)) if (pathLike(t)) files.add(t.replace(/^\.\//, ""));
  return [...files];
}

const covers = (rel, changed) => changed === rel || changed.startsWith(`${rel.replace(/\/$/, "")}/`) || rel.startsWith(`${changed}/`);

/**
 * @param {{prev: {signature: string}|null, failures: object[], contract: object, changedFiles: string[]}} p
 *   `changedFiles` = the files the round changed (committed since its start plus the working tree).
 * @returns {{futile: boolean, reason?: string, ids?: string[], kinds?: string[], touched?: string[]}}
 */
export function futileRound({ prev, failures, contract, changedFiles = [] }) {
  if (!prev?.signature) return { futile: false };
  const signature = roundSignature(failures);
  if (signature !== prev.signature) return { futile: false };
  const changed = (changedFiles ?? []).filter((f) => f && !String(f).startsWith(".forge-lean/"));
  const rel = relevantFiles(contract, failures);
  const touched = rel.length ? changed.filter((c) => rel.some((r) => covers(r, c))) : changed; // no linked files: any change counts as progress
  if (touched.length) return { futile: false };
  const { ids, kinds } = JSON.parse(signature);
  return { futile: true, ids, kinds, touched, reason: `the same failing ${ids.length ? `requirement(s) ${ids.join(", ")}` : "finding(s)"} (${kinds.join(", ") || "same kind"}) after a builder round that changed ${rel.length ? `none of their files or tests (${rel.slice(0, 6).join(", ")})` : "no file"}` };
}
