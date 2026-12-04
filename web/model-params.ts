// Parse/compose Cursor parameterized model values: base[k=v,k=v].
export interface ParsedModel { base: string; params: Record<string, string> }

export function parseModelValue(value: string): ParsedModel {
  const m = /^(.*?)\[(.*)\]$/.exec(value);
  if (!m) return { base: value, params: {} };
  const params: Record<string, string> = {};
  for (const part of m[2].split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== "") params[key] = part.slice(eq + 1).trim();
  }
  return { base: m[1], params };
}

export function composeModelValue(base: string, params: Record<string, string>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== "");
  return base + "[" + entries.map(([k, v]) => k + "=" + v).join(",") + "]";
}

export function baseOf(value: string): string {
  return parseModelValue(value).base;
}

// Find the option matching base + params exactly, else same base with closest params, else first of base.
export function matchOption(values: string[], base: string, params: Record<string, string>): string | null {
  const ofBase = values.filter((v) => baseOf(v) === base);
  if (ofBase.length === 0) return null;
  const exact = composeModelValue(base, params);
  if (ofBase.includes(exact)) return exact;
  let best: string | null = null;
  let bestScore = -1;
  for (const v of ofBase) {
    const p = parseModelValue(v).params;
    let score = 0;
    for (const [k, val] of Object.entries(params)) if (p[k] === val) score++;
    if (score > bestScore) { bestScore = score; best = v; }
  }
  return best ?? ofBase[0];
}

export function uniqueBases(values: string[]): string[] {
  const seen: string[] = [];
  for (const v of values) { const b = baseOf(v); if (!seen.includes(b)) seen.push(b); }
  return seen;
}

export function paramValues(values: string[], base: string, key: string): string[] {
  const seen: string[] = [];
  for (const v of values) {
    const p = parseModelValue(v);
    if (p.base !== base) continue;
    const val = p.params[key];
    if (val !== undefined && !seen.includes(val)) seen.push(val);
  }
  return seen;
}

export function paramKeys(values: string[], base: string): string[] {
  const seen: string[] = [];
  for (const v of values) {
    const p = parseModelValue(v);
    if (p.base !== base) continue;
    for (const k of Object.keys(p.params)) if (!seen.includes(k)) seen.push(k);
  }
  return seen;
}
