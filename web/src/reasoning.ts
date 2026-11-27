export interface ReasoningSection {
  title?: string;
  paragraphs: string[];
}

const clean = (s: string) =>
  s
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(^|\s)[*_]{1,2}([^*_\n]+)[*_]{1,2}(?=\s|[.,;:!?]|$)/g, "$1$2")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .trim();

export function parseReasoning(text: string): ReasoningSection[] {
  const sections: ReasoningSection[] = [];
  const parts = text.split(/\*\*([^*\n]+)\*\*/);
  let current: ReasoningSection = { paragraphs: [] };
  let joinNext = false;
  const flushText = (body: string) => {
    body.split(/\n\s*\n/).forEach((p, j) => {
      const c = clean(p.replace(/\s*\n\s*/g, " "));
      if (!c) return;
      if (j === 0 && joinNext && current.paragraphs.length) current.paragraphs.push(`${current.paragraphs.pop()} ${c}`.replace(/\s+([.,;:!?])/g, "$1"));
      else current.paragraphs.push(c);
    });
    joinNext = false;
  };
  parts.forEach((part, i) => {
    if (i % 2 === 0) return flushText(part);
    const before = parts[i - 1] ?? "";
    const startsBlock = i === 1 ? !before.trim() : /(\n|[.!?:]\s*)$/.test(before) || !before.trim();
    if (startsBlock) {
      if (current.title || current.paragraphs.length) sections.push(current);
      current = { title: part.trim(), paragraphs: [] };
    } else {
      const last = current.paragraphs.pop() ?? "";
      current.paragraphs.push(`${last} ${part.trim()}`.trim());
      joinNext = true;
    }
  });
  if (current.title || current.paragraphs.length) sections.push(current);
  return sections;
}
