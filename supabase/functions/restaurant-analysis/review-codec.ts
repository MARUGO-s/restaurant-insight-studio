// Compact wire format only. Neither a quote ID nor a menu entry is evidence.
// Expand before the ordinary source, integrity and report checks. Never mutate the draft.
type Product = { id: string; name: string; price: string; conditions: string; site: string; source: string };
type Note = { id: string; text: string; menuInventory?: Product[] };
const fields = ["name", "price", "conditions", "site", "source"] as const;

export function reviewIndex(agents: Note[]) {
  const quotes = new Map<string, { agentId: string; claim: string }>();
  const products = agents.flatMap(a => a.menuInventory ?? []);
  // A literal marker in quoted material must never be assigned to another claim.
  const reserved = new Set(agents.flatMap(a => a.text.match(/Q[1-9]\d*/g) ?? []));
  let next = 1;
  const notes = agents.map(agent => agent.text.replace(/[^\r\n]+/g, line => {
    // Keep Markdown tables, headings and links intact. Unmarked text and smaller
    // spans are always available by direct quotation, including across lines.
    if (/^\s*#|[|｜]|https?:\/\/|Q\d+:/i.test(line)) return line;
    return line.replace(/[^。！？]+[。！？]*/g, sentence => {
      const claim = sentence.trim();
      if (claim.length < 20 || claim.length > 220 || !/[\p{L}\p{N}]/u.test(claim)) return sentence;
      while (reserved.has("Q" + next)) next++;
      const id = "Q" + next++;
      quotes.set(id, { agentId: agent.id, claim });
      return sentence.replace(claim, () => id + ":" + claim);
    });
  }));
  return { notes, quotes, products };
}

export async function reviewIndexHash(agents: Note[]) {
  const { quotes, products } = reviewIndex(agents);
  // Use fixed field order across jsonb round trips. Pin the mapping as well as
  // the raw notes so a later change to segmentation cannot retarget an ID.
  const value = [1, agents.map(a => [a.id, a.text]), [...quotes], products.map(p => [p.id, ...fields.map(k => p[k])])];
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

export async function expandReviews(report: Record<string, unknown>, agents: Note[], pin: unknown) {
  const claims = report.claimReviews, items = report.productReviews;
  const hasTuples = (rows: unknown) => Array.isArray(rows) && rows.some(Array.isArray);
  if (!hasTuples(claims) && !hasTuples(items)) return;
  if (typeof pin !== "string" || pin !== await reviewIndexHash(agents)) {
    throw new Error("引用と商品台帳を生成時の原文と照合できませんでした。");
  }
  const { quotes, products } = reviewIndex(agents);
  if (Array.isArray(claims)) report.claimReviews = claims.map((row, i) => {
    if (!Array.isArray(row)) return row; // Object form used by older drafts.
    const [ref, decision, reason, sources] = row;
    const quote = typeof ref === "string" ? quotes.get(ref)
      : Array.isArray(ref) && ref.length === 2 && ref.every(x => typeof x === "string")
      ? { agentId: ref[0], claim: ref[1] } : undefined;
    if (row.length !== 4 || !quote) throw new Error("claimReviews[" + i + "]: 原文IDまたは逐語引用が不正です。");
    return { ...quote, decision, reason, sources };
  });
  if (Array.isArray(items)) report.productReviews = items.map((row, i) => {
    if (!Array.isArray(row)) return row;
    const [id, status, reason, sources, patch] = row;
    const review = { id, status, reason, sources };
    const invalid = () => new Error("productReviews[" + i + "]: 商品IDまたは訂正項目が不正です。");
    if (row.length !== (status === "corrected" ? 5 : 4)) throw invalid();
    if (status !== "corrected") return review;
    const matches = products.filter(p => p.id === id);
    if (matches.length !== 1 || !patch || typeof patch !== "object" || Array.isArray(patch)
      || !Object.keys(patch).length || !Object.keys(patch).every(k => fields.some(f => f === k)
        && typeof patch[k] === "string" && patch[k].trim())) throw invalid();
    const corrected = Object.fromEntries(fields.map(k => [k, Object.hasOwn(patch, k) ? patch[k] : matches[0][k]]));
    return { ...review, corrected };
  });
}
