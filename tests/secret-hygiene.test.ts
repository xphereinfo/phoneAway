import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const IGNORED_DIRS = new Set([".git", "node_modules", ".wrangler", "dist", "coverage"]);
const IGNORED_FILES = new Set(["docs/phoneAway_Architecture_v0.1.txt", ".gitleaks.toml", "package-lock.json"]);

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "Twilio Account SID", regex: /\bAC[0-9a-fA-F]{32}\b/ },
  { name: "Twilio API Key SID", regex: /\bSK[0-9a-fA-F]{32}\b/ },
  { name: "PEM private key", regex: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  {
    name: "Hardcoded Cloudflare token",
    regex: /(cloudflare[_-]?api[_-]?token|cf[_-]?api[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9_-]{32,}["']?/i,
  },
];

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

describe("repository secret hygiene", () => {
  it("contains no committed credentials, private keys, or live provider tokens", async () => {
    const root = process.cwd();
    const files = await walkFiles(root);
    const findings: string[] = [];

    for (const file of files) {
      const rel = relative(root, file);
      if (IGNORED_FILES.has(rel) || rel === "tests/secret-hygiene.test.ts") continue;

      const content = await readFile(file, "utf8");
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.regex.test(content)) {
          findings.push(`${rel}: matched ${pattern.name}`);
        }
      }
    }

    expect(findings).toEqual([]);
  });
});
