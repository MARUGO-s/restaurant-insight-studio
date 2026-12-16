type Occurrence = { index: number; ref: string };
type Group = { index: number; occurrences: Occurrence[] };
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

// Call immediately after expandReviews. Only the server's validated Q lookup
// can distinguish repeated occurrences from a second review of the same Q.
// Leave any mixed or ambiguous group intact for the ordinary integrity gate.
export function consolidateUnverified(report: Record<string, unknown>, quoteRefs: Map<number, string>) {
  const groups: Group[] = [];
  const remap = new Map<number, number>();
  const rows = report.claimReviews;
  if (!Array.isArray(rows)) return { groups, remap };

  const byQuote = new Map<string, number[]>();
  for (const [index, row] of rows.entries()) {
    remap.set(index, index);
    if (!nonempty(row?.agentId) || !nonempty(row.claim)) continue;
    const key = JSON.stringify([row.agentId, row.claim]);
    const indices = byQuote.get(key) ?? [];
    indices.push(index);
    byQuote.set(key, indices);
  }

  const combined = new Map<number, Occurrence[]>();
  const repeated = new Map<number, number>();
  for (const indices of byQuote.values()) {
    if (indices.length < 2) continue;
    const occurrences = indices.map(index => ({ index, ref: quoteRefs.get(index) ?? "" }));
    const targetDecision = rows[indices[0]]?.decision;
    if (!["unverified", "rejected"].includes(targetDecision)) continue;
    if (occurrences.some(({ index, ref }) => {
      const row = rows[index];
      return !/^Q[1-9]\d*$/.test(ref) || row.decision !== targetDecision || !nonempty(row.reason)
        || !Array.isArray(row.sources) || row.sources.length !== 0;
    }) || new Set(occurrences.map(o => o.ref)).size !== occurrences.length) continue;
    combined.set(indices[0], occurrences);
    for (const i of indices.slice(1)) repeated.set(i, indices[0]);
  }
  if (!combined.size) return { groups, remap };

  // The original metered text stays intact. Preserve each reason in order,
  // anchored to its own occurrence, without manufacturing evidence or votes.
  const compact = [];
  const refs = new Map(quoteRefs);
  quoteRefs.clear();
  for (const [i, row] of rows.entries()) {
    const first = repeated.get(i);
    if (first !== undefined) {
      remap.set(i, remap.get(first)!);
      continue;
    }
    const index = compact.length;
    remap.set(i, index);
    if (refs.has(i)) quoteRefs.set(index, refs.get(i)!);
    const occurrences = combined.get(i);
    if (!occurrences) { compact.push(row); continue; }
    groups.push({ index, occurrences });
    const reason = occurrences.map(o => `【${o.ref}】${rows[o.index].reason}`).join("\n");
    compact.push({ ...row, reason });
  }
  report.claimReviews = compact;
  return { groups, remap };
}
