// Human-friendly chat titles derived from the first user message.

const DEFAULT_MAX = 40;

export function titleFromText(text: string, max: number = DEFAULT_MAX): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0);
  const collapsed = (firstLine ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return "New chat";
  if (collapsed.length <= max) return collapsed;
  return collapsed.slice(0, max) + "\u2026";
}
