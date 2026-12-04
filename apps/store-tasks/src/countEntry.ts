/** Closing-count entry shapes: staff type quantities only; units stay on the field. */

export type CountEntryMode = "number" | "whole_pct" | "pair";

export type CountEntrySpec = {
  mode: CountEntryMode;
  /** Shown after the first quantity (e.g. "tubs", "boxes"). */
  unitA: string;
  /** Second quantity label for pair / whole_pct ("%"). */
  unitB?: string;
};

/** Manager presets — value is stored on count_items.unit. */
export const UNIT_PRESETS: { value: string; label: string }[] = [
  { value: "tubs + %", label: "tubs + % open" },
  { value: "boxes + stacks", label: "boxes + stacks" },
  { value: "tubs", label: "tubs" },
  { value: "boxes", label: "boxes" },
  { value: "stacks", label: "stacks" },
  { value: "bunches", label: "bunches" },
  { value: "cartons", label: "cartons" },
  { value: "pairs", label: "pairs" },
  { value: "each", label: "each" },
];

const WHOLE_PCT = /tubs\s*\+\s*%|%\s*open/i;
const PAIR = /boxes?\s*\+\s*stacks?/i;

export function entrySpec(unit: string | null | undefined): CountEntrySpec {
  const u = (unit || "").trim();
  if (!u) return { mode: "number", unitA: "" };
  if (WHOLE_PCT.test(u)) return { mode: "whole_pct", unitA: "tubs", unitB: "%" };
  if (PAIR.test(u)) return { mode: "pair", unitA: "boxes", unitB: "stacks" };
  return { mode: "number", unitA: u };
}

/** Section/name defaults when a store has not set unit yet (Austin Dec 2026 practice). */
export function defaultUnit(section: string | null | undefined, name: string): string {
  const sec = (section || "").trim().toLowerCase();
  const n = name.trim().toLowerCase();
  if (sec === "bases") {
    if (n.includes("blade") || n.includes("partial")) return "tubs";
    return "tubs + %";
  }
  if (sec === "granola") return "tubs + %";
  if (sec === "butters") return "tubs";
  if (sec === "bowls") return n.includes("lid") ? "stacks" : "boxes + stacks";
  if (sec === "smoothies") return n.includes("spoon") ? "boxes" : "boxes + stacks";
  if (sec === "gloves") return "pairs";
  if (sec === "milks") return "cartons";
  if (sec === "fruit") return n.includes("banana") ? "bunches" : "each";
  return "each";
}

export function withDefaultUnit<T extends { name: string; section?: string | null; unit?: string | null }>(item: T): T & { unit: string } {
  const unit = (item.unit || "").trim() || defaultUnit(item.section, item.name);
  return { ...item, unit };
}

/** Digits with at most one decimal point — keeps a trailing "." so staff can type 1.5. */
export function sanitizeQty(raw: string): string {
  let s = raw.replace(/[^\d.]/g, "");
  const dot = s.indexOf(".");
  if (dot !== -1) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, "");
  return s;
}

/** Incomplete decimals while typing ("1.") still round-trip through parse/format. */
const QTY = String.raw`(\d+\.?\d*|\.\d*)`;

/** Pull quantities out of a stored free-text value (Austin legacy or new). */
export function parseEntry(raw: string | undefined, spec: CountEntrySpec): { a: string; b: string } {
  const s = (raw || "").trim();
  if (!s) return { a: "", b: "" };
  if (spec.mode === "whole_pct") {
    const m = s.match(new RegExp(`^${QTY}\\s*\\+\\s*${QTY}\\s*%?$`));
    if (m) return { a: m[1], b: m[2] };
    const only = s.match(new RegExp(`^${QTY}`));
    return { a: only?.[1] ?? "", b: "" };
  }
  if (spec.mode === "pair") {
    const m = s.match(new RegExp(`^${QTY}\\s*(?:box|boxes)?\\s*\\+\\s*${QTY}\\s*(?:stack|stacks)?$`, "i"));
    if (m) return { a: m[1], b: m[2] };
    const only = s.match(new RegExp(`^${QTY}`));
    return { a: only?.[1] ?? "", b: "" };
  }
  const m = s.match(new RegExp(`^${QTY}`));
  return { a: m?.[1] ?? s, b: "" };
}

/** True when every quantity the field needs is a finished number (no blank, no trailing "."). */
export function entryComplete(raw: string | undefined, spec: CountEntrySpec): boolean {
  const { a, b } = parseEntry(raw, spec);
  const done = (q: string) => Boolean(q) && !q.endsWith(".") && !Number.isNaN(Number(q));
  if (spec.mode === "number") return done(a);
  return done(a) && done(b);
}

/** Build the stored string inventory / Slack already understand. */
export function formatEntry(a: string, b: string, spec: CountEntrySpec): string {
  const left = a.trim();
  const right = b.trim();
  if (!left && !right) return "";
  if (spec.mode === "whole_pct") {
    if (!left) return "";
    return right ? `${left}+${right}%` : left;
  }
  if (spec.mode === "pair") {
    if (!left && !right) return "";
    if (left && right) return `${left}box+${right}stack`;
    if (left) return `${left}box`;
    return `${right}stack`;
  }
  return left;
}

export function displayEntry(raw: string | undefined, spec: CountEntrySpec): string {
  const { a, b } = parseEntry(raw, spec);
  if (!a && !b) return "";
  if (spec.mode === "whole_pct") {
    if (a && b) return `${a} ${spec.unitA} + ${b}${spec.unitB}`;
    return a ? `${a} ${spec.unitA}` : "";
  }
  if (spec.mode === "pair") {
    const bits = [
      a ? `${a} ${spec.unitA}` : "",
      b ? `${b} ${spec.unitB}` : "",
    ].filter(Boolean);
    return bits.join(" + ");
  }
  return spec.unitA ? `${a} ${spec.unitA}` : a;
}
