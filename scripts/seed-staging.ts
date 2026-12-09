import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildStagingSeedPlan } from "../src/menu/loader.js";

/**
 * Admin script that validates the test `menu.v1` snapshot and loads it into D1, R2, and KV
 * (Section 11.1). Supports:
 *   --local        Seed local Wrangler D1/R2/KV state (default)
 *   --remote       Seed remote staging D1/R2/KV on the existing XphereInfo Cloudflare account
 *   --dry-run      Validate and print the seed plan without executing Wrangler commands
 *   --menu <path>  Path to menu.v1 JSON (default data/menus/test-restaurant-menu.v1.json)
 *   --transfer-e164 <+1...>  Optional test transfer phone number (D5)
 *   --twilio-number <+1...>  Optional upgraded Twilio test number (D2)
 *   --twilio-sid <PN...>     Optional Twilio IncomingPhoneNumber SID
 */

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function runWrangler(wranglerArgs: string[]): void {
  console.log(`> npx wrangler ${wranglerArgs.join(" ")}`);
  execFileSync("npx", ["wrangler", ...wranglerArgs], { stdio: "inherit" });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isRemote = args.includes("--remote");
  const isDryRun = args.includes("--dry-run");
  const withR2 = args.includes("--with-r2");
  const menuArg = getArg(args, "--menu") ?? "data/menus/test-restaurant-menu.v1.json";
  const transferE164 = getArg(args, "--transfer-e164") ?? null;
  const twilioNumberE164 = getArg(args, "--twilio-number") ?? null;
  const twilioNumberSid = getArg(args, "--twilio-sid") ?? null;
  const validatedBy = getArg(args, "--validated-by") ?? "staging-seed-cli";

  const raw = await readFile(resolve(process.cwd(), menuArg), "utf8");
  const parsed: unknown = JSON.parse(raw);

  const plan = await buildStagingSeedPlan({
    menu: parsed,
    validatedBy,
    transferE164,
    twilioNumberE164,
    twilioNumberSid,
  });

  console.log(
    `Validated ${menuArg}: ${plan.itemCount} items, version v${plan.kvMenuValue.menu.version}, checksum ${plan.checksum.slice(0, 12)}...`
  );

  if (isDryRun) {
    console.log("\n--- DRY RUN: D1 SQL ---\n" + plan.d1Sql);
    if (withR2) {
      console.log(`\n--- DRY RUN: R2 key ---\n${plan.r2Key}`);
    } else {
      console.log("\n--- DRY RUN: R2 skipped (pass --with-r2 once R2 is enabled on the account) ---");
    }
    console.log(`\n--- DRY RUN: KV keys ---\n${plan.kvMenuKey}${plan.kvNumberKey ? `, ${plan.kvNumberKey}` : ""}`);
    return;
  }

  const targetFlag = isRemote ? "--remote" : "--local";
  const workDir = await mkdtemp(join(tmpdir(), "phoneaway-seed-"));

  try {
    const sqlPath = join(workDir, "seed.sql");
    const menuJsonPath = join(workDir, "menu.v1.json");
    const kvMenuPath = join(workDir, "kv-menu.json");

    await writeFile(sqlPath, plan.d1Sql, "utf8");
    await writeFile(menuJsonPath, JSON.stringify(plan.kvMenuValue.menu, null, 2), "utf8");
    await writeFile(kvMenuPath, JSON.stringify(plan.kvMenuValue), "utf8");

    // 1. Apply D1 seed SQL
    runWrangler(["d1", "execute", "phoneaway-staging-db", targetFlag, "--file", sqlPath]);

    // 2. Upload versioned menu snapshot to R2 only when R2 is enabled (--with-r2)
    if (withR2) {
      runWrangler([
        "r2",
        "object",
        "put",
        `phoneaway-staging-media/${plan.r2Key}`,
        targetFlag,
        "--file",
        menuJsonPath,
        "--content-type",
        "application/json",
      ]);
    } else {
      console.log("Skipping R2 upload (R2 not enabled yet; pass --with-r2 once bound).");
    }

    // 3. Point restaurant's active menu snapshot in KV
    runWrangler([
      "kv",
      "key",
      "put",
      "--binding",
      "KV",
      targetFlag,
      plan.kvMenuKey,
      "--path",
      kvMenuPath,
    ]);

    // 4. Cache number-to-restaurant mapping in KV only if a real Twilio number was provided
    if (plan.kvNumberKey && plan.kvNumberValue) {
      const kvNumPath = join(workDir, "kv-number.json");
      await writeFile(kvNumPath, JSON.stringify(plan.kvNumberValue), "utf8");
      runWrangler([
        "kv",
        "key",
        "put",
        "--binding",
        "KV",
        targetFlag,
        plan.kvNumberKey,
        "--path",
        kvNumPath,
      ]);
    }

    console.log(`Staging seed complete (${isRemote ? "remote" : "local"}).`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Staging seed failed:", err);
  process.exit(1);
});
