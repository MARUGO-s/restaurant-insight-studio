import { parseUniqueJson } from "./json.ts";
import { isJsonType, readBounded } from "./wire.ts";

export type Verify = {
  prior_id: string;
  hermes_id: string;
  prior_sha256: string;
  hermes_sha256: string;
  report_sha256: string;
};
export type Save = Verify & { report: string };
export type VerifyReceipt = {
  id: string;
  created_at: string;
  report_sha256: string;
};
export type SaveReceipt = VerifyReceipt & { inserted: boolean };
export type Dependencies = {
  publicKey: string | null;
  now: () => number;
  save: (input: Save) => Promise<unknown>;
  verify: (input: Verify) => Promise<unknown>;
};

const REPORT_LIMIT = 1024 * 1024;
const WIRE_LIMIT = 2 * REPORT_LIMIT + 1024;
const WINDOW = 300;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const META_FIELDS = [
  "prior_id",
  "hermes_id",
  "prior_sha256",
  "hermes_sha256",
  "report_sha256",
];
const RECEIPT_FIELDS = ["id", "created_at", "report_sha256"];
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function isTimestamp(value: unknown): value is string {
  if (
    !matches(
      value,
      /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
    ) ||
    !Number.isFinite(Date.parse(value))
  ) return false;
  const date = value.slice(0, 10);
  const midnight = new Date(`${date}T00:00:00Z`);
  return midnight.toISOString().slice(0, 10) === date;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function fromBase64url(
  value: string,
  size: number,
): Uint8Array<ArrayBuffer> | null {
  if (
    value.length !== Math.ceil(size * 8 / 6) || !/^[A-Za-z0-9_-]+$/.test(value)
  ) return null;
  try {
    const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    if (
      binary.length !== size ||
      btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(
          /=+$/,
          "",
        ) !== value
    ) return null;
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function validReport(text: string, input: Verify): boolean {
  let report: unknown;
  try {
    report = parseUniqueJson(text);
  } catch {
    return false;
  }
  // The renderer can treat a top-level "report" as a wrapper, not authored content.
  if (
    !object(report) || Object.hasOwn(report, "report") ||
    !Array.isArray(report.keyFindings) ||
    !Array.isArray(report.actionPlan) ||
    !Array.isArray(report.detailSections) ||
    !object(report.merge) || Object.hasOwn(report, "referenceFiles") ||
    report.detailSections.length > 128 || !report.keyFindings.every(object) ||
    !report.actionPlan.every(object) || !report.detailSections.every(object)
  ) return false;
  const ids = report.merge.sourceReportIds;
  return Array.isArray(ids) && ids.length === 2 && ids[0] === input.prior_id &&
    ids[1] === input.hermes_id &&
    report.detailSections.filter((section) =>
        object(section) && section.id === "owner-merge-lineage-v1"
      ).length === 1;
}

export function createHandler(deps: Dependencies) {
  const rawKey = deps.publicKey === null
    ? null
    : fromBase64url(deps.publicKey, 32);
  const verificationKey = rawKey
    ? crypto.subtle.importKey("raw", rawKey, "Ed25519", false, ["verify"])
      .catch(() => null)
    : null;
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
      return reply(405, { error: "method_not_allowed" });
    }
    const t = req.headers.get("x-ris-timestamp") ?? "";
    const s = fromBase64url(req.headers.get("x-ris-signature") ?? "", 64);
    if (
      !/^\d{10}$/.test(t) || Math.abs(deps.now() - Number(t)) > WINDOW || !s
    ) {
      return reply(401, { error: "unauthorized" });
    }
    const key = await verificationKey;
    if (!key) return reply(503, { error: "disabled" });
    if (!isJsonType(req.headers)) {
      return reply(415, { error: "unsupported_type" });
    }
    try {
      const bytes = await readBounded(req, WIRE_LIMIT);
      if (!bytes) return reply(413, { error: "invalid_size" });
      const message = encoder.encode(
        `ris-hermes-merge-save-v1\n${t}\n${await sha256(bytes)}`,
      );
      if (!await crypto.subtle.verify("Ed25519", key, s, message)) {
        return reply(401, { error: "unauthorized" });
      }
      let data: unknown;
      try {
        data = parseUniqueJson(decoder.decode(bytes));
      } catch {
        return reply(400, { error: "invalid_report" });
      }
      if (
        !object(data) || (data.action !== "save" && data.action !== "verify") ||
        !matches(data.prior_id, UUID) || !matches(data.hermes_id, UUID) ||
        data.prior_id === data.hermes_id ||
        !matches(data.prior_sha256, HASH) ||
        !matches(data.hermes_sha256, HASH) ||
        !matches(data.report_sha256, HASH)
      ) return reply(400, { error: "invalid_report" });
      const saving = data.action === "save";
      if (
        !exact(data, ["action", ...META_FIELDS, ...(saving ? ["report"] : [])])
      ) {
        return reply(400, { error: "invalid_report" });
      }
      const meta: Verify = {
        prior_id: data.prior_id,
        hermes_id: data.hermes_id,
        prior_sha256: data.prior_sha256,
        hermes_sha256: data.hermes_sha256,
        report_sha256: data.report_sha256,
      };
      let out: unknown;
      if (saving) {
        const report = data.report;
        if (typeof report !== "string" || /[\uD800-\uDFFF]/u.test(report)) {
          return reply(400, { error: "invalid_report" });
        }
        const reportBytes = encoder.encode(report);
        if (reportBytes.byteLength > REPORT_LIMIT) {
          return reply(413, { error: "invalid_size" });
        }
        if (
          await sha256(reportBytes) !== meta.report_sha256 ||
          !validReport(report, meta)
        ) {
          return reply(400, { error: "invalid_report" });
        }
        out = await deps.save({ ...meta, report });
      } else {
        out = await deps.verify(meta);
        if (out === null) return reply(404, { error: "not_found" });
      }
      if (
        !object(out) ||
        !exact(out, [...RECEIPT_FIELDS, ...(saving ? ["inserted"] : [])]) ||
        !matches(out.id, UUID) || !isTimestamp(out.created_at) ||
        out.report_sha256 !== meta.report_sha256 ||
        (saving && typeof out.inserted !== "boolean")
      ) {
        return reply(502, { error: "unverified" });
      }
      const receipt: VerifyReceipt = {
        id: out.id,
        created_at: out.created_at,
        report_sha256: out.report_sha256,
      };
      return reply(
        200,
        saving ? { ...receipt, inserted: out.inserted } : receipt,
      );
    } catch {
      return reply(502, { error: "unverified" });
    }
  };
}
