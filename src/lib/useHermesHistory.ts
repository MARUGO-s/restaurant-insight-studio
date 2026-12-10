import { useEffect, useState } from "react";
import { supabase } from "./supabase";

export type Issue = { id: string; store_slug: string; store_name: string; report_date: string; revision: number };
export const HERMES_TABLE = "restaurant_insight_hermes_reports";
const PAGE_SIZE = 16;

function initial(scope: string) {
  return { scope, rows: [] as Issue[], count: null as number | null, selected: null as Issue | null,
    offset: 0, attempt: 0, more: false, loading: true, error: false };
}

// Fetch owner-scoped metadata only. The merge picker sends explicit source IDs, not bodies.
export function useHermesHistory(ownerId: string | undefined, epoch: number, loadAll = false) {
  const scope = `${ownerId ?? "guest"}:${epoch}`;
  const [state, setState] = useState(() => initial(scope));
  // Discard even a same-user previous login before rendering private titles/counts.
  if (scope !== state.scope) setState(initial(scope));
  const { offset, attempt } = state;
  useEffect(() => {
    if (!ownerId) return;
    const abort = new AbortController();
    async function load(id: string) {
      try {
        const { data, count, error } = await supabase.from(HERMES_TABLE)
          .select("id,store_slug,store_name,report_date,revision", { count: "exact" })
          .eq("owner_id", id).order("report_date", { ascending: false }).order("revision", { ascending: false })
          .order("id").range(offset, offset + PAGE_SIZE).abortSignal(abort.signal);
        if (error || !data) throw new Error();
        if (abort.signal.aborted) return;
        setState(old => {
          if (old.scope !== scope) return old;
          const merged = new Map((offset ? old.rows : []).map(row => [row.id, row]));
          for (const row of data.slice(0, PAGE_SIZE)) merged.set(row.id, row);
          return { ...old, rows: [...merged.values()], count: Number.isSafeInteger(count) ? count : null,
            more: data.length > PAGE_SIZE, loading: false, error: false };
        });
      } catch {
        if (!abort.signal.aborted) setState(old => old.scope !== scope ? old : { ...old, count: null, loading: false, error: true });
      }
    }
    void load(ownerId);
    return () => abort.abort();
  }, [ownerId, scope, offset, attempt]);
  useEffect(() => {
    if (!loadAll || state.loading || state.error || !state.more) return;
    setState(old => old.scope === scope && !old.loading && old.more && !old.error
      ? { ...old, loading: true, offset: old.offset + PAGE_SIZE } : old);
  }, [loadAll, scope, state.loading, state.error, state.more]);
  return { ...state,
    select: (selected: Issue | null) => setState(old => ({ ...old, selected })),
    retry: () => setState(old => ({ ...old, loading: true, error: false, attempt: old.attempt + 1 })),
    next: () => setState(old => old.loading || !old.more ? old : { ...old, loading: true, offset: old.offset + PAGE_SIZE }),
  };
}
export type HermesHistory = ReturnType<typeof useHermesHistory>;
