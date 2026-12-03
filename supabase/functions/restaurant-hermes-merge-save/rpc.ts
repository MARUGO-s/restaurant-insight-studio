import type { Dependencies, Save, Verify } from "./handler.ts";
import { parseUniqueJson } from "./json.ts";
import { isJsonType, readBounded } from "./wire.ts";

const RPC_SAVE = "restaurant_insight_cloud_save_hermes_merge";
const RPC_VERIFY = "restaurant_insight_cloud_verify_hermes_merge";
const RPC_RESPONSE_LIMIT = 4096;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function createRpc(
  url: string | undefined,
  roleKey: string | undefined,
  fetcher: typeof fetch = fetch,
): Pick<Dependencies, "save" | "verify"> | null {
  if (!url || !/^https:\/\/[a-z]{20}\.supabase\.co$/.test(url) || !roleKey) {
    return null;
  }

  const call = async (
    route: typeof RPC_SAVE | typeof RPC_VERIFY,
    input: Verify,
    report?: string,
  ): Promise<unknown> => {
    const result = await fetcher(`${url}/rest/v1/rpc/${route}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        apikey: roleKey,
        authorization: `Bearer ${roleKey}`,
        "content-type": "application/json",
        "content-profile": "public",
        accept: "application/json",
      },
      body: JSON.stringify({
        p_prior_id: input.prior_id,
        p_hermes_id: input.hermes_id,
        p_prior_sha256: input.prior_sha256,
        p_hermes_sha256: input.hermes_sha256,
        p_report_sha256: input.report_sha256,
        ...(route === RPC_SAVE ? { p_report: report } : {}),
      }),
    });
    if (
      result.status !== 200 || result.redirected || !isJsonType(result.headers)
    ) {
      void result.body?.cancel().catch(() => {});
      throw new Error("rpc_not_verified");
    }
    const bytes = await readBounded(result, RPC_RESPONSE_LIMIT);
    if (!bytes) throw new Error("rpc_not_verified");
    return parseUniqueJson(decoder.decode(bytes));
  };

  return {
    save: (input: Save) => call(RPC_SAVE, input, input.report),
    verify: (input: Verify) => call(RPC_VERIFY, input),
  };
}
