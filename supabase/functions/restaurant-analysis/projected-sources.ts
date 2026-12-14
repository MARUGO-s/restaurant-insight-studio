type Note = { id: string; text: string };

function uniqueOffset(text: string, quote: string) {
  const start = text.indexOf(quote);
  return start >= 0 && start === text.lastIndexOf(quote) ? start : -1;
}

function splitsNumber(text: string, offset: number) {
  return /\p{Nd}$/u.test(text.slice(0, offset)) && /^\p{Nd}/u.test(text.slice(offset));
}

// The caller verifies both pins and expands the review's sources first. Only
// undo the existing display projection; never infer a URL or add a citation.
export function restoreSourceQuotes(
  report: Record<string, unknown>, agents: Note[], index: string[], project: (value: string) => string,
): number[] {
  const restored: number[] = [];
  if (!Array.isArray(report.claimReviews)) return restored;
  const projections = new Map<Note, string>();
  reviews: for (const [i, review] of report.claimReviews.entries()) {
    const claim = review?.claim;
    if (typeof claim !== "string" || !/SRC\d/.test(claim) || !Array.isArray(review.sources)
      || /〔出典未確認〕|https?:\/\//i.test(claim) || !/[\p{L}\p{N}]/u.test(claim.replace(/SRC\d+/g, ""))) continue;
    const matches = agents.filter(a => a.id === review.agentId);
    if (matches.length !== 1) continue;
    const agent = matches[0], raw = agent.text;
    if (/SRC\d/.test(raw)) continue; // A literal source ID is not a projection.
    const shown = projections.get(agent) ?? project(raw);
    projections.set(agent, shown);
    const start = uniqueOffset(shown, claim);
    if (start < 0 || splitsNumber(shown, start) || splitsNumber(shown, start + claim.length)) continue;

    const sources = new Set(review.sources);
    let original = "", offset = 0;
    for (const match of claim.matchAll(/SRC(\d+)/g)) {
      const url = index[Number(match[1]) - 1];
      if (!/^[1-9]\d{0,5}$/.test(match[1]) || !url || !/^https?:\/\//i.test(url)
        || !sources.has(url) || project(url) !== match[0]) continue reviews;
      original += claim.slice(offset, match.index) + url;
      offset = match.index + match[0].length;
      if (original.length > raw.length) continue reviews;
    }
    original += claim.slice(offset);
    if (project(original) !== claim) continue;
    const position = uniqueOffset(raw, original);
    if (position < 0) continue;
    // Require the same span on both sides. A substring beginning inside a
    // longer URL, or a prefix of a different registered URL, is not a witness.
    if (project(raw.slice(0, position)) !== shown.slice(0, start)
      || project(raw.slice(position + original.length)) !== shown.slice(start + claim.length)) continue;
    review.claim = original;
    restored.push(i);
  }
  return restored;
}
