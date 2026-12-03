// JSON.parse validates syntax; scan the original text because it silently
// collapses duplicate keys (including differently escaped copies of a key).
export function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const containers: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case "{":
        containers.push(new Set());
        break;
      case "[":
        containers.push(null);
        break;
      case "}":
      case "]":
        containers.pop();
        break;
      case '"': {
        const start = i++;
        while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
        const keys = containers[containers.length - 1];
        if (!keys) break;
        let next = i + 1;
        while (next < text.length && /[ \t\n\r]/.test(text[next])) next++;
        if (text[next] !== ":") break;
        const key: string = JSON.parse(text.slice(start, i + 1));
        if (keys.has(key)) throw new SyntaxError("duplicate JSON key");
        keys.add(key);
        break;
      }
    }
  }
  return value;
}
