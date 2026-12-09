import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { computeMenuChecksum, validateMenuSnapshot } from "../src/menu/validator.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

async function main(): Promise<void> {
  const filePathArg = process.argv[2] ?? "data/menus/test-restaurant-menu.v1.json";
  const absolutePath = resolve(process.cwd(), filePathArg);

  const rawText = await readFile(absolutePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);

  // Enforce the D4 test-menu bounds (50 to 100 items)
  const result = validateMenuSnapshot(parsed, { minItems: 50, maxItems: 100 });

  if (!result.valid) {
    console.error(`Menu validation FAILED for ${filePathArg}:`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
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
}

main().catch((err) => {
  console.error("Fatal error validating menu:", err);
  process.exit(1);
});
