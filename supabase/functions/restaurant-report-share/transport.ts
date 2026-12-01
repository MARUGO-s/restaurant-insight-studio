// Never forward browser headers, follow redirects, log upstream bodies, or retry a paid request.
export async function serviceRequest(
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Service unavailable");
  const response = await fetch(new URL(`/rest/v1/${path}`, url), {
    method,
    headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Service unavailable");
  }
  return response;
}
export async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  return (await serviceRequest(`rpc/${name}`, "POST", args)).json();
}

export async function boundedJson(message: Request | Response, maxBytes: number): Promise<unknown> {
  if (!message.body || Number(message.headers.get("Content-Length")) > maxBytes) throw new Error("Invalid body");
  const reader = message.body.getReader(), buf = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - size) {
        void reader.cancel().catch(() => {});
        throw new Error("Invalid body");
      }
      buf.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, size)));
}
