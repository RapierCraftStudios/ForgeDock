// #6529: the dispatcher's tick polls ride one in-process GraphQL batch (gh-reader) instead of a spawned `gh issue list` each.
// A failed batch falls back to the old read, so a GraphQL outage never changes which issues are blocked.

/**
 * `getBlocked` seam of orchestrate: the numbers (of `issues()`) that are open and carry `label`.
 * @param {{reader:{withLabel:Function}, label:string, issues:()=>number[], fallback:()=>Promise<number[]>}} o
 */
export function makeBlockedPoll({ reader, label, issues, fallback }) {
  return async () => {
    const list = [...new Set((issues() ?? []).map(Number).filter(Number.isInteger))];
    try { return await reader.withLabel(label, list); } catch { return fallback(); }
  };
}
