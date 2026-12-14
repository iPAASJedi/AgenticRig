/**
 * A small Markdown subset to Atlassian Document Format, enough for the descriptions the harness
 * writes: headings (#..###), paragraphs, "- " and "1. " lists, fenced code blocks, tables with a
 * header row, and **bold** / `code` inline marks.
 */
type Node = { type: string; text?: string; content?: Node[]; attrs?: Record<string, unknown>; marks?: { type: string; attrs?: Record<string, unknown> }[] };

function inline(text: string): Node[] {
  const out: Node[] = [];
  const re = /(\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
  let last = 0;
  for (let m; (m = re.exec(text)); ) {
    if (m.index > last) out.push({ type: "text", text: text.slice(last, m.index) });
    if (m[2] !== undefined) out.push({ type: "text", text: m[2], marks: [{ type: "strong" }] });
    else if (m[3] !== undefined) out.push({ type: "text", text: m[3], marks: [{ type: "code" }] });
    else out.push({ type: "text", text: m[4], marks: [{ type: "link", attrs: { href: m[5] } }] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out.filter((n) => n.text);
}

const para = (text: string): Node => ({ type: "paragraph", content: inline(text) });
const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

export function markdownToAdf(md: string): { type: "doc"; version: 1; content: Node[] } {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const content: Node[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { content.push({ type: "heading", attrs: { level: h[1].length }, content: inline(h[2]) }); i++; continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { content.push({ type: "rule" }); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      content.push({ type: "blockquote", content: markdownToAdf(body.join("\n")).content.filter((n) => n.type === "paragraph" || n.type === "bulletList" || n.type === "orderedList") });
      continue;
    }
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) body.push(lines[i++]);
      i++;
      content.push({ type: "codeBlock", ...(lang ? { attrs: { language: lang } } : {}), content: body.length ? [{ type: "text", text: body.join("\n") }] : [] });
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const header = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      const cell = (type: string, t: string): Node => ({ type, content: [para(t)] });
      content.push({
        type: "table",
        content: [
          { type: "tableRow", content: header.map((t) => cell("tableHeader", t)) },
          ...rows.map((r) => ({ type: "tableRow", content: header.map((_, k) => cell("tableCell", r[k] ?? "")) })),
        ],
      });
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/, ordered = /^\s*\d+\.\s+(.*)$/;
    if (bullet.test(line) || ordered.test(line)) {
      const re = bullet.test(line) ? bullet : ordered;
      const items: Node[] = [];
      while (i < lines.length && re.test(lines[i])) items.push({ type: "listItem", content: [para(lines[i++].match(re)![1])] });
      content.push({ type: re === bullet ? "bulletList" : "orderedList", content: items });
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*[-*]\s|\s*\d+\.\s|\s*\||\s*>)/.test(lines[i])) buf.push(lines[i++].trim());
    if (!buf.length) buf.push(lines[i++].trim());
    content.push(para(buf.join(" ")));
  }
  return { type: "doc", version: 1, content };
}
