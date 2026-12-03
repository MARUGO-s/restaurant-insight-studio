import { createHandler } from "./handler.ts";
import { DEPLOYED_PUBLIC_KEY } from "./public-key.ts";
import { createRpc } from "./rpc.ts";

const rpc = createRpc(
  Deno.env.get("SUPABASE_URL"),
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
);
const key = Deno.env.get("RIS_HERMES_MERGE_SAVE_PUBLIC_KEY") ??
  DEPLOYED_PUBLIC_KEY;
const unavailable = () => Promise.reject(new Error("backend_not_configured"));

Deno.serve(createHandler({
  publicKey: rpc ? key : null,
  now: () => Math.floor(Date.now() / 1000),
  save: rpc?.save ?? unavailable,
  verify: rpc?.verify ?? unavailable,
}));
