import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { computeMenuChecksum, validateMenuSnapshot } from "../src/menu/validator.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

async function validateOne(filePathArg: string): Promise<boolean> {
  const absolutePath = resolve(process.cwd(), filePathArg);
  const rawText = await readFile(absolutePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);

  const result = validateMenuSnapshot(parsed, { minItems: 50, maxItems: 100 });

  if (!result.valid) {
    console.error(`Menu validation FAILED for ${filePathArg}:`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    return false;
  }

  const checksum = await computeMenuChecksum(parsed as MenuSnapshotV1);
  console.log(`Menu validation PASSED: ${filePathArg}`);
  console.log(
    JSON.stringify(
      {
        ...result.summary,
        checksum,
      },
      null,
      2
    )
  );
  return true;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const validateAll = args.includes("--all") || args.length === 0;
  const files = validateAll
    ? (await readdir(resolve(process.cwd(), "data/menus")))
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => `data/menus/${name}`)
    : [args.find((arg) => !arg.startsWith("--")) ?? "data/menus/test-restaurant-menu.v1.json"];

  let ok = true;
  for (const file of files) {
    const passed = await validateOne(file);
    if (!passed) ok = false;
  }
  if (!ok) process.exit(1);
}

main().catch((err) => {
  console.error("Fatal error validating menu:", err);
  process.exit(1);
});
