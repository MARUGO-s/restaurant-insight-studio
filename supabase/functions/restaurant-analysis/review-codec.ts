// Compact wire format only. Neither a quote ID nor a menu entry is evidence.
// Expand before the ordinary source, integrity and report checks. Never mutate the draft.
type Product = { id: string; name: string; price: string; conditions: string; site: string; source: string };
type Note = { id: string; text: string; menuInventory?: Product[] };
const fields = ["name", "price", "conditions", "site", "source"] as const;

// Add markers only outside links and at unambiguous sentence/cell boundaries.
// Leave complex Markdown available for the existing literal quotation fallback.
function extendNote(text: string, mark: (claim: string) => string) {
  let fence = "";
  const annotate = (span: string) => {
    const claim = span.trim();
    if (claim.length < 24 || claim.length > 220 || /[<>()（）「」『』*_~#]/.test(claim)
      || (claim.match(/[ぁ-んァ-ン一-龯]/g)?.length ?? 0) < 12) return span;
    return span.replace(claim, () => mark(claim));
  };
  return text.replace(/[^\r\n]+/g, line => {
    const delimiter = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter || fence) {
      if (!fence) fence = delimiter!;
      else if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = "";
      return line;
    }
    if (/^\s*#|^(?: {4}|\t)|Q\d+:|[\\\x60]/i.test(line)) return line;
    if (/[|｜]/.test(line)) {
      const sep = /^\s*([|｜])/.exec(line)?.[1];
      if (!sep || !line.trimEnd().endsWith(sep)) return line;
      // A bare URL may consume an adjacent pipe and the next cell when the
      // prompt substitutes source IDs. Do not insert markers inside such text.
      if (line.match(/https?:\/\/[^\s)\]]+/gi)?.some(url => /[|｜][^|｜]/.test(url))) return line;
      const cells = line.split(sep);
      if (cells.length < 4 || cells.some(cell => /[|｜]/.test(cell) ||
        (/[\[\]]/.test(cell) && !/^\s*\[[^\[\]]+\]\(https?:\/\/[^\s()]+\)\s*$/i.test(cell)))) return line;
      return cells.map(cell => /https?:\/\/|[。！？]\s*\S/i.test(cell) ? cell : annotate(cell)).join(sep);
    }
    if (!/https?:\/\//i.test(line)) return line;
    const parts = line.split(/(!?\[[^\[\]]+\]\(https?:\/\/[^\s()]+\)|https?:\/\/\S+)/i);
    if (parts.some((part, i) => !(i % 2) && /[\[\]]/.test(part))) return line;
    return parts.map((part, i) => {
      if (i % 2 || (i && !/^\s/.test(part))) return part;
      const prefix = i ? "" : /^\s*(?:[-+*]|\d+[.)])\s+/.exec(part)?.[0] ?? "";
      const prose = part.slice(prefix.length);
      if (/[「」『』*_~]/.test(prose)) return part;
      return prefix + prose.replace(/[^。！？]+[。！？]*/g, s => /[。！？]$/.test(s) ? annotate(s) : s);
    }).join("");
  });
}

export function reviewIndex(agents: Note[], extended = false) {
  const quotes = new Map<string, { agentId: string; claim: string }>();
  const products = agents.flatMap(a => a.menuInventory ?? []);
  // A literal marker in quoted material must never be assigned to another claim.
  const reserved = new Set(agents.flatMap(a => a.text.match(/Q[1-9]\d*/g) ?? []));
  let next = 1;
  const mark = (agentId: string, claim: string) => {
    while (reserved.has("Q" + next)) next++;
    const id = "Q" + next++;
    quotes.set(id, { agentId, claim });
    return id + ":" + claim;
  };
  const notes = agents.map(agent => agent.text.replace(/[^\r\n]+/g, line => {
    // Keep Markdown tables, headings and links intact. Unmarked text and smaller
    // spans are always available by direct quotation, including across lines.
    if (/^\s*#|[|｜]|https?:\/\/|Q\d+:/i.test(line)) return line;
    return line.replace(/[^。！？]+[。！？]*/g, sentence => {
      const claim = sentence.trim();
      if (claim.length < 20 || claim.length > 220 || !/[\p{L}\p{N}]/u.test(claim)) return sentence;
      return sentence.replace(claim, () => mark(agent.id, claim));
    });
  }));
  // Allocate after all v1 IDs, so an old ID never changes its meaning. A
  // repeated claim within one agent needs only one marker, wherever cited.
  if (extended) {
    const seen = new Set([...quotes.values()].map(q => q.agentId + "\n" + q.claim));
    notes.forEach((text, i) => {
      const agentId = agents[i].id;
      notes[i] = extendNote(text, claim => {
        const key = agentId + "\n" + claim;
        if (seen.has(key)) return claim;
        seen.add(key);
        return mark(agentId, claim);
      });
    });
  }
  return { notes, quotes, products };
}

async function hashIndex(agents: Note[], { quotes, products }: ReturnType<typeof reviewIndex>, extended: boolean) {
  // Use fixed field order across jsonb round trips. Pin the mapping as well as
  // the raw notes so a later change to segmentation cannot retarget an ID.
  const value = [extended ? 2 : 1, agents.map(a => [a.id, a.text]), [...quotes], products.map(p => [p.id, ...fields.map(k => p[k])])];
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

export function reviewIndexHash(agents: Note[], extended = false) {
  return hashIndex(agents, reviewIndex(agents, extended), extended);
}

export async function expandReviews(report: Record<string, unknown>, agents: Note[], pin: unknown) {
  // Only a pinned Q tuple identifies a server-issued occurrence. Keep the
  // witness separate from any fields supplied in legacy review objects.
  const quoteRefs = new Map<number, string>();
  const claims = report.claimReviews, items = report.productReviews;
  const hasTuples = (rows: unknown) => Array.isArray(rows) && rows.some(Array.isArray);
  if (!hasTuples(claims) && !hasTuples(items)) return quoteRefs;
  const mismatch = () => new Error("引用と商品台帳を生成時の原文と照合できませんでした。");
  if (typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin)) throw mismatch();
  let index = reviewIndex(agents, true);
  if (pin !== await hashIndex(agents, index, true)) {
    index = reviewIndex(agents);
    if (pin !== await hashIndex(agents, index, false)) throw mismatch();
  }
  const { quotes, products } = index;
  if (Array.isArray(claims)) report.claimReviews = claims.map((row, i) => {
    if (!Array.isArray(row)) return row; // Object form used by older drafts.
    const [ref, decision, reason, sources] = row;
    const quote = typeof ref === "string" ? quotes.get(ref)
      : Array.isArray(ref) && ref.length === 2 && ref.every(x => typeof x === "string")
      ? { agentId: ref[0], claim: ref[1] } : undefined;
    if (row.length !== 4 || !quote) throw new Error("claimReviews[" + i + "]: 原文IDまたは逐語引用が不正です。");
    if (typeof ref === "string") quoteRefs.set(i, ref);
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
  return quoteRefs;
}
