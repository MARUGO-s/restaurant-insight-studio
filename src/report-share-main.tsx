import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { SharedReportPage, shareTokenFromFragment } from "./SharedReportView";
import "./style.css";
import "./shared-report.css";

const root = createRoot(document.getElementById("root")!);
let visit = 0;
function render() {
  document.title = "店舗分析レポート";
  const token = shareTokenFromFragment(window.location.hash);
  flushSync(() => root.render(<SharedReportPage key={++visit} baseUrl={import.meta.env.VITE_SUPABASE_URL} token={token}/>));
}
window.addEventListener("hashchange", render);
// Drop the entire visit before a document can enter the back/forward cache.
window.addEventListener("pagehide", () => {
  document.title = "店舗分析レポート";
  flushSync(() => root.render(null));
});
window.addEventListener("pageshow", event => { if (event.persisted) render(); });
render();
