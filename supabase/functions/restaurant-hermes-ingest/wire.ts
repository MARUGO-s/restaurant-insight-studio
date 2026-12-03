export const HTML_LIMIT = 4 * 1024 * 1024;
// JSON may escape every HTML byte as two bytes, e.g. quotes in text.
export const WIRE_LIMIT = 2 * HTML_LIMIT + 1024;
export const HASH = /^[0-9a-f]{64}$/;
export const enc = new TextEncoder();
export async function digestHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2,"0")).join("");
}
export function signingMessage(timestamp: string, hash: string) {
  return enc.encode(`ris-hermes-ingest-v1\n${timestamp}\n${hash}`);
}
export function fromBase64url(value: string, bytes: number): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length !== Math.ceil(bytes * 8 / 6)) return null;
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  if (decoded.length !== bytes || btoa(decoded).replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "") !== value) return null;
  return Uint8Array.from(decoded, c => c.charCodeAt(0));
}
export function isIssueDate(s: unknown, nowUnix: number): s is string {
  if (typeof s !== "string" || ! /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s)) return false;
  const d = new Date(s+"T00:00:00.000Z");
  const todayJst = new Date((nowUnix+9*60*60)*1000).toISOString().slice(0,10);
  return s >= "2000-01-01" && s <= todayJst && !Number.isNaN(d.valueOf()) && d.toISOString().slice(0,10) === s;
}
