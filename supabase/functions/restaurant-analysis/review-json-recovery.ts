// Recover only redundant array wrappers around complete compact review rows.
// Never repair strings, fields, row values, missing separators or truncated rows.
const REPORT_KEYS = new Set([
  "webSources", "claimReviews", "literalClaimReviews", "productReviews",
  "overallAssessment", "keyMessage", "researchCoverage", "keyFindings",
  "strengths", "actionPlan", "limitations", "detailedReport", "detailSections",
  "additionalSections", "conflicts", "provenance", "formatVersion",
]);
const AGENTS = ["market", "gourmet", "social"];
const PATCH_KEYS = new Set(["name", "price", "conditions", "site", "source"]);

function validClaimTuple(row: any): boolean {
  const citation = row?.[0];
  return Array.isArray(row) && row.length === 4
    && ((typeof citation === "string" && /^(?:Q[1-9]\d*|L[1-9]\d*_[1-9]\d*)$/.test(citation))
      || (Array.isArray(citation) && citation.length === 2 && AGENTS.includes(citation[0]) && typeof citation[1] === "string" && !!citation[1].trim()))
    && ["supported", "conditional", "unverified", "rejected"].includes(row[1])
    && typeof row[2] === "string" && !!row[2].trim()
    && Array.isArray(row[3]) && row[3].every((v: unknown) => typeof v === "string");
}

function validProductTuple(row: any): boolean {
  if (!Array.isArray(row) || typeof row[0] !== "string" || !/^M[1-9]\d*$/.test(row[0])
    || !["confirmed", "corrected", "unverified", "rejected"].includes(row[1])
    || typeof row[2] !== "string" || !row[2].trim()
    || !Array.isArray(row[3]) || !row[3].every((v: unknown) => typeof v === "string")) return false;
  if (row[1] !== "corrected") return row.length === 4;
  const patch = row[4];
  return row.length === 5 && !!patch && typeof patch === "object" && !Array.isArray(patch)
    && Object.keys(patch).length > 0
    && Object.entries(patch).every(([k, v]) => PATCH_KEYS.has(k) && typeof v === "string" && !!v.trim());
}

export function recoverReviewJson(text: string): { text: string; rows: number; removedOpeningBrackets: number; removedClosingBrackets: number } | null {
  if (text.length > 2_000_000) return null;
  const whitespace = (i: number) => { while (/\s/.test(text[i] ?? "") && i < text.length) i++; return i; };
  const stringEnd = (start: number) => {
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') return i + 1;
    }
    throw new Error("unfinished string");
  };
  const unwrapSpan = (slice: string, kind: "claim" | "product") => {
    const sWhitespace = (i: number) => { while (/\s/.test(slice[i] ?? "") && i < slice.length) i++; return i; };
    const sStringEnd = (start: number) => {
      for (let i = start + 1; i < slice.length; i++) {
        if (slice[i] === "\\") i++;
        else if (slice[i] === '"') return i + 1;
      }
      throw new Error("unfinished string");
    };
    const rows: string[] = [];
    let opens = 0, closes = 0, delimiter = "", i = 0;
    while (i < slice.length) {
      const c = slice[i];
      if (/\s/.test(c) || c === "," || c === "]") {
        delimiter += c;
        if (c === "]") closes++;
        i++; continue;
      }
      if (c !== "[") return null;
      const first = sWhitespace(i + 1);
      const nested = slice[first] === "[" ? sWhitespace(first + 1) : -1;
      const isRow = slice[first] === '"' || (kind === "claim" && nested >= 0 && slice[nested] === '"'
        && AGENTS.includes(JSON.parse(slice.slice(nested, sStringEnd(nested)))));
      if (!isRow) {
        if (slice[first] !== "[") return null;
        delimiter += "["; opens++; i++; continue;
      }
      if (rows.length ? delimiter.replace(/[\s\[\]]/g, "") !== "," : !/^\s*\[\s*(?:\[\s*)*$/.test(delimiter)) return null;
      const begin = i, stack: string[] = [];
      for (; i < slice.length; i++) {
        if (slice[i] === '"') { i = sStringEnd(i) - 1; continue; }
        if (slice[i] === "[" || slice[i] === "{") stack.push(slice[i]);
        else if (slice[i] === "]" || slice[i] === "}") {
          if (stack.pop() !== (slice[i] === "]" ? "[" : "{")) return null;
          if (!stack.length) { i++; break; }
        }
      }
      if (stack.length) return null;
      const raw = slice.slice(begin, i), row = JSON.parse(raw);
      if (!(kind === "claim" ? validClaimTuple(row) : validProductTuple(row))) return null;
      rows.push(raw); delimiter = "";
      if (rows.length > 5000) return null;
    }
    if (!rows.length || !/^\s*\](?:\s*\])*\s*$/.test(delimiter) || opens < 1 || closes < 1) return null;
    return { text: "[" + rows.join(",") + "]", rows: rows.length, extraOpen: opens - 1, extraClose: closes - 1 };
  };

  try {
    const keyTokens: { key: string; keyStart: number; valueStart: number }[] = [];
    const counts = new Map<string, number>();
    for (let i = 0; i < text.length; i++) if (text[i] === '"') {
      const end = stringEnd(i), key = JSON.parse(text.slice(i, end));
      const colon = whitespace(end);
      if (text[colon] === ":" && REPORT_KEYS.has(key)) {
        const before = text.slice(0, i).trimEnd();
        const prev = before.at(-1);
        if (prev === "{" || prev === ",") {
          keyTokens.push({ key, keyStart: i, valueStart: whitespace(colon + 1) });
        }
        if (key === "claimReviews" || key === "productReviews") counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      i = end - 1;
    }
    if ((counts.get("claimReviews") ?? 0) > 1 || (counts.get("productReviews") ?? 0) > 1) return null;
    const findEnd = (tokenIndex: number): number => {
      const next = keyTokens[tokenIndex + 1];
      if (next) {
        const comma = text.slice(0, next.keyStart).search(/,\s*$/);
        return comma > keyTokens[tokenIndex].valueStart ? comma : -1;
      }
      // Last recognized report key: must close report object and root object at the end.
      const tail = text.search(/\}\s*\}\s*$/);
      return tail > keyTokens[tokenIndex].valueStart ? tail : -1;
    };

    const targets: { key: "claimReviews" | "productReviews"; start: number; end: number }[] = [];
    for (const [idx, token] of keyTokens.entries()) {
      if (token.key !== "claimReviews" && token.key !== "productReviews") continue;
      if (text[token.valueStart] !== "[") continue;
      const end = findEnd(idx);
      if (end <= token.valueStart) return null;
      targets.push({ key: token.key, start: token.valueStart, end });
    }
    if (!targets.some(t => t.key === "claimReviews")) return null;

    // Verify the surrounding JSON skeleton parses cleanly as { report: { ... } } with no duplicate keys.
    let skeletonText = text;
    for (const target of [...targets].sort((a, b) => b.start - a.start)) {
      skeletonText = skeletonText.slice(0, target.start) + "[]" + skeletonText.slice(target.end);
    }
    const skeleton = JSON.parse(skeletonText);
    if (!skeleton || typeof skeleton !== "object" || Array.isArray(skeleton)
      || !skeleton.report || typeof skeleton.report !== "object" || Array.isArray(skeleton.report)
      || !Array.isArray(skeleton.report.claimReviews)) return null;

    let repaired = text, totalRows = 0, removedOpen = 0, removedClose = 0;
    for (const target of [...targets].sort((a, b) => b.start - a.start)) {
      const slice = text.slice(target.start, target.end);
      const isClaim = target.key === "claimReviews";
      let directValid = false;
      try {
        const parsedSlice = JSON.parse(slice);
        directValid = Array.isArray(parsedSlice) && parsedSlice.every(row =>
          !Array.isArray(row) ? (!!row && typeof row === "object") : (isClaim ? validClaimTuple(row) : validProductTuple(row)));
      } catch { directValid = false; }
      if (directValid) continue;
      const unwrapped = unwrapSpan(slice, isClaim ? "claim" : "product");
      if (!unwrapped || (unwrapped.extraOpen === 0 && unwrapped.extraClose === 0)) return null;
      repaired = repaired.slice(0, target.start) + unwrapped.text + repaired.slice(target.end);
      totalRows += unwrapped.rows;
      removedOpen += unwrapped.extraOpen;
      removedClose += unwrapped.extraClose;
    }
    if (removedOpen === 0 && removedClose === 0) return null;
    const parsed = JSON.parse(repaired);
    if (!Array.isArray(parsed?.report?.claimReviews)) return null;
    return { text: repaired, rows: totalRows, removedOpeningBrackets: removedOpen, removedClosingBrackets: removedClose };
  } catch { return null; }
}
