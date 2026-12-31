import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..");
/** Value imports only: `import type` is erased before the script runs. */
const IMPORTS = /^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;

function fileFor(spec: string, from: string): string | null {
  const base = spec.startsWith("@/") ? join(root, spec.slice(2)) : spec.startsWith(".") ? join(dirname(from), spec) : null;
  if (!base) return null;
  return [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base].find((f) => /\.tsx?$/.test(f) && existsSync(f)) ?? null;
}

function packagesReached(entry: string): string[] {
  const seen = new Set([entry]);
  const packages = new Set<string>();
  for (const file of seen) {
    for (const [, spec] of readFileSync(file, "utf8").matchAll(IMPORTS)) {
      const next = fileFor(spec, file);
      if (next) seen.add(next);
      else packages.add(spec);
    }
  }
  return [...packages];
}

// Scripts run by plain Node (GitHub Actions), where `next/navigation` throws on load.
describe("console scripts", () => {
  const scripts = readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".ts"));
  it.each(scripts)("%s loads without the page router", (name) => {
    expect(packagesReached(join(root, "scripts", name))).not.toContain("next/navigation");
  });
});
