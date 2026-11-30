import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { supabase } from "./lib/supabase";

// This component lives for one entry by one signed-in account. Nothing is persisted.
export function CostsTabGate({ isCurrent, onCancel, children }: {
  isCurrent: () => boolean; onCancel: () => void; children: ReactNode;
}) {
  const [input, setInput] = useState("");
  const [status, setStatus] = useState<"locked" | "checking" | "verified">("locked");
  const [error, setError] = useState("");
  const mounted = useRef(false), checking = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function verify(event: FormEvent) {
    event.preventDefault();
    if (!input || checking.current || !isCurrent()) return;
    checking.current = true; setStatus("checking"); setError(""); setInput("");
    try {
      const result = await supabase.rpc("restaurant_insight_verify_costs_tab", { p_password: input });
      if (!mounted.current || !isCurrent()) return;
      if (result.error) throw new Error();
      if (result.data === true) { setStatus("verified"); return; }
      setError("パスワードを確認して、もう一度入力してください。");
    } catch {
      if (!mounted.current || !isCurrent()) return;
      setError("パスワードを確認できませんでした。もう一度お試しください。");
    } finally { checking.current = false; }
    setStatus("locked");
  }

  if (status === "verified") return <>{children}</>;
  return <section className="costs-tab-gate auth-card">
    <h2>API料金の閲覧確認</h2><p>このタブを開くたびに、閲覧用パスワードを入力してください。</p>
    <form onSubmit={verify} autoComplete="off">
      <label>API料金のパスワード<input type="password" autoComplete="off" required autoFocus readOnly={status === "checking"} value={input} onChange={e => setInput(e.target.value)} /></label>
      {error && <p className="error-banner" role="alert">{error}</p>}
      <button className="primary-button" type="submit" disabled={status === "checking" || !input}>{status === "checking" ? "確認中…" : "確認して表示"}</button>
      <button className="secondary-button" type="button" onClick={onCancel}>キャンセル</button>
    </form>
  </section>;
}
