// Recover only redundant array wrappers around complete compact review rows.
// Never repair strings, fields, row values, missing separators or truncated rows.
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
  try {
    const positions = new Map<string, number[]>();
    for (let i = 0; i < text.length; i++) if (text[i] === '"') {
      const end = stringEnd(i), key = JSON.parse(text.slice(i, end));
      const colon = whitespace(end);
      if ((key === "claimReviews" || key === "productReviews") && text[colon] === ":") {
        positions.set(key, [...(positions.get(key) ?? []), whitespace(colon + 1)]);
      }
      i = end - 1;
    }
    if (positions.get("claimReviews")?.length !== 1 || positions.get("productReviews")?.length !== 1) return null;
    const start = positions.get("claimReviews")![0];
    const productStart = positions.get("productReviews")![0];
    // Find the sibling key without assuming the length of its whitespace.
    const keyStart = text.lastIndexOf('"productReviews"', productStart);
    const comma = text.slice(0, keyStart).search(/,\s*$/);
    if (text[start] !== "[" || comma <= start) return null;
    const skeleton = JSON.parse(text.slice(0, start) + "[]" + text.slice(comma));
    if (!Array.isArray(skeleton?.report?.claimReviews) || !Array.isArray(skeleton?.report?.productReviews)) return null;
    const rows: string[] = [];
    let opens = 0, closes = 0, delimiter = "", i = start;
    const agents = ["market", "gourmet", "social"];
    while (i < comma) {
      const c = text[i];
      if (/\s/.test(c) || c === "," || c === "]") {
        delimiter += c;
        if (c === "]") closes++;
        i++; continue;
      }
      if (c !== "[") return null;
      const first = whitespace(i + 1);
      const nested = text[first] === "[" ? whitespace(first + 1) : -1;
      const isRow = text[first] === '"' || (nested >= 0 && text[nested] === '"'
        && agents.includes(JSON.parse(text.slice(nested, stringEnd(nested)))));
      if (!isRow) {
        if (text[first] !== "[") return null;
        delimiter += "["; opens++; i++; continue;
      }
      if ((rows.length ? delimiter.replace(/[\s\[\]]/g, "") !== "," : !/^\s*\[\s*(?:\[\s*)*$/.test(delimiter))) return null;
      const begin = i, stack: string[] = [];
      for (; i < comma; i++) {
        if (text[i] === '"') { i = stringEnd(i) - 1; continue; }
        if (text[i] === "[" || text[i] === "{") stack.push(text[i]);
        else if (text[i] === "]" || text[i] === "}") {
          if (stack.pop() !== (text[i] === "]" ? "[" : "{")) return null;
          if (!stack.length) { i++; break; }
        }
      }
      if (stack.length) return null;
      const raw = text.slice(begin, i), row = JSON.parse(raw);
      const citation = row?.[0];
      if (!Array.isArray(row) || row.length !== 4
        || !(typeof citation === "string" && /^(?:Q[1-9]\d*|L[1-9]\d*_[1-9]\d*)$/.test(citation)
          || Array.isArray(citation) && citation.length === 2 && agents.includes(citation[0]) && typeof citation[1] === "string" && citation[1].trim())
        || !["supported", "conditional", "unverified", "rejected"].includes(row[1])
        || typeof row[2] !== "string" || !row[2].trim()
        || !Array.isArray(row[3]) || !row[3].every((v: unknown) => typeof v === "string")) return null;
      rows.push(raw); delimiter = "";
      if (rows.length > 5000) return null;
    }
    if (!rows.length || !/^\s*\](?:\s*\])*\s*$/.test(delimiter) || opens <= closes || closes < 1) return null;
    const repaired = text.slice(0, start) + "[" + rows.join(",") + "]" + text.slice(comma);
    const parsed = JSON.parse(repaired);
    if (parsed.report.claimReviews.length !== rows.length) return null;
    return { text: repaired, rows: rows.length, removedOpeningBrackets: opens - 1, removedClosingBrackets: closes - 1 };
  } catch { return null; }
}
