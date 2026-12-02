import type { ListItem, PhrasingContent, Root, TableCell, TableRow } from "mdast";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

function comparisonRow(item: ListItem): { label: string; row: TableRow } | null {
  const block = item.children[0];
  if (item.children.length !== 1 || block?.type !== "paragraph") return null;
  const [label, divider, ...remaining] = block.children;
  if (label?.type !== "strong" || label.children.length !== 1 || label.children[0]?.type !== "text" || divider?.type !== "text") return null;
  const heading = label.children[0].value.trim();
  const value = /^\s*[:：]\s*([\s\S]*)$/.exec(divider.value);
  if (!heading || heading.length > 40 || !value || (!value[1].trim() && !remaining.length)) return null;
  const description: PhrasingContent[] = value[1] ? [{ type: "text", value: value[1] }, ...remaining] : remaining;
  return { label: heading, row: { type: "tableRow", children: [{ type: "tableCell", children: label.children }, { type: "tableCell", children: description }] } };
}

// GFM discards overflow cells and HTML auto-numbers lists. If those rules
// would change the answer's facts, preserve the entire original as inert text.
function preserveLiteralAnswer() {
  return (root: Root, file: { toString(): string }) => {
    const source = file.toString();
    type Node = Root | Root["children"][number] | TableRow | TableCell | ListItem;
    function losesText(node: Node): boolean {
      if (node.type === "table" && node.children.some(row => row.children.length > (node.children[0]?.children.length ?? 0))) return true;
      if (node.type === "list" && node.ordered && node.children.some((item, index) => {
        const at = item.position?.start.offset;
        const marker = at == null ? null : /^(\d{1,9})[.)]/.exec(source.slice(at, at + 10))?.[1];
        return !marker || marker.length >= 4 || marker !== String((node.start ?? 1) + index);
      })) return true;
      return "children" in node && node.children.some(losesText);
    }
    if (losesText(root)) root.children = [{ type: "paragraph", children: [{ type: "text", value: source }] }];
  };
}

// CommonMark can leave balanced bold markers as text when punctuation such
// as 〜 touches Japanese words. Recover only simple, unescaped inline spans.
function japaneseBold() {
  return (root: Root, file: { toString(): string }) => {
    const source = file.toString();
    type Node = Root | Root["children"][number] | TableRow | TableCell | ListItem;
    function walk(node: Node) {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        node.children = node.children.flatMap((part): PhrasingContent[] => {
          const start = part.position?.start.offset, end = part.position?.end.offset;
          if (part.type !== "text" || start == null || end == null || source.slice(start, end) !== part.value) return [part];
          const pieces: PhrasingContent[] = [];
          let cursor = 0;
          for (const hit of part.value.matchAll(/(?<![\\*])\*\*([^*\s](?:[^*\r\n]*[^*\s])?)\*\*(?!\*)/g)) {
            if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}、。〜～]/u.test(hit[1])) continue;
            const index = hit.index!;
            if (index > cursor) pieces.push({ type: "text", value: part.value.slice(cursor, index) });
            pieces.push({ type: "strong", children: [{ type: "text", value: hit[1] }] });
            cursor = index + hit[0].length;
          }
          if (!pieces.length) return [part];
          if (cursor < part.value.length) pieces.push({ type: "text", value: part.value.slice(cursor) });
          return pieces;
        });
      } else if ("children" in node) node.children.forEach(walk);
    }
    walk(root);
  };
}

// Only an unambiguous, top-level comparison list is reformatted. Keep its
// order, content, inline citations and qualifying paragraphs; do not re-summarize.
function comparisonTable(question: string) {
  return () => (root: Root) => {
    if (!/比較|相違|違い|差異|食い違い|異なる/.test(question) || root.children.some(node => node.type === "table")) return;
    const candidates = root.children.flatMap((block,index) => {
      if (block.type !== "list" || block.ordered || block.children.length < 2 || block.children.some(item => item.checked != null)) return [];
      const rows = block.children.map(comparisonRow);
      if (rows.some(row => row === null) || new Set(rows.map(row => row?.label)).size !== rows.length) return [];
      return [{ index, rows: rows.flatMap(row => row ? [row.row] : []) }];
    });
    if (candidates.length !== 1) return;
    const [{ index, rows }] = candidates;
    const cell = (value: string): TableCell => ({ type: "tableCell", children: [{ type: "text", value }] });
    const header: TableRow = { type: "tableRow", children: [cell("項目"), cell(/掲載/.test(question) ? "掲載内容の違い" : "比較内容")] };
    root.children[index] = { type: "table", children: [header, ...rows] };
  };
}

const components: Components = {
  // Shared answers have never activated model-provided links. Keep the text
  // and destination visible without changing navigation or starting requests.
  a: ({children, href}) => <span>{children}{href && children !== href ? `（${href}）` : ""}</span>,
  img: ({alt}) => alt ? <span>{alt}</span> : null,
  p: ({node,children}) => {
    const first = node?.children[0];
    return <p className={first?.type === "text" && first.value.trimStart().startsWith("※") ? "answer-note" : undefined}>{children}</p>;
  },
  strong: ({children}) => <strong className={typeof children === "string" && /^(?:翌?\d{1,2}:\d{2}|[0-9,]{1,11}(?:円[〜～]?|席))$/.test(children) ? "answer-quantity" : undefined}>{children}</strong>,
  th: ({children, style}) => <th scope="col" style={style}>{children}</th>,
};

export function SharedAnswer({ text, question }: { text: string; question: string }) {
  return <div className="shared-answer" dir="auto">
    <Markdown remarkPlugins={[remarkGfm, preserveLiteralAnswer, japaneseBold, comparisonTable(question)]} components={components}>{text}</Markdown>
  </div>;
}
