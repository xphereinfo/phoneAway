import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildStagingSeedPlan } from "../src/menu/loader.js";
import {
  buildPickerNumberSql,
  buildPickerSeedSql,
  findRestaurantConfig,
  loadRestaurantCatalogConfig,
} from "../src/menu/restaurant-config.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

/**
 * Admin script that validates `menu.v1` snapshots and loads them into D1, R2, and KV
 * (Section 11.1). Supports:
 *   --local        Seed local Wrangler D1/R2/KV state (default)
 *   --remote       Seed remote staging D1/R2/KV on the existing XphereInfo Cloudflare account
 *   --dry-run      Validate and print the seed plan without executing Wrangler commands
 *   --menu <path>  Path to menu.v1 JSON (default data/menus/test-restaurant-menu.v1.json)
 *   --all          Seed every restaurant in data/restaurants.json
 *   --picker       Map --twilio-number to the staging picker group instead of one restaurant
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

async function seedOneMenu(options: {
  menuPath: string;
  validatedBy: string;
  transferE164: string | null;
  twilioNumberE164: string | null;
  twilioNumberSid: string | null;
  isRemote: boolean;
  isDryRun: boolean;
  withR2: boolean;
}): Promise<void> {
  const raw = await readFile(resolve(process.cwd(), options.menuPath), "utf8");
  const parsed: unknown = JSON.parse(raw);
  const menu = parsed as MenuSnapshotV1;
  const catalog = await loadRestaurantCatalogConfig();
  const restaurantConfig = findRestaurantConfig(catalog, menu.restaurantId);

  const plan = await buildStagingSeedPlan({
    menu: parsed,
    validatedBy: options.validatedBy,
    transferE164: options.transferE164,
    twilioNumberE164: options.twilioNumberE164,
    twilioNumberSid: options.twilioNumberSid,
    timezone: restaurantConfig?.timezone,
    prepMinutes: restaurantConfig?.prepMinutes,
    maxOrderCents: restaurantConfig?.maxOrderCents,
    hours: restaurantConfig?.hours,
    restaurantName: restaurantConfig?.name,
  });

  console.log(
    `Validated ${options.menuPath}: ${plan.itemCount} items, version v${plan.kvMenuValue.menu.version}, checksum ${plan.checksum.slice(0, 12)}...`
  );
  if (restaurantConfig) {
    console.log(
      `Using config hours for ${restaurantConfig.name} (${restaurantConfig.timezone}, prep ${restaurantConfig.prepMinutes} min).`
    );
  }

  if (options.isDryRun) {
    console.log("\n--- DRY RUN: D1 SQL ---\n" + plan.d1Sql);
    if (options.withR2) {
      console.log(`\n--- DRY RUN: R2 key ---\n${plan.r2Key}`);
    } else {
      console.log("\n--- DRY RUN: R2 skipped (pass --with-r2 once R2 is enabled on the account) ---");
    }
    console.log(`\n--- DRY RUN: KV keys ---\n${plan.kvMenuKey}${plan.kvNumberKey ? `, ${plan.kvNumberKey}` : ""}`);
    return;
  }

  const targetFlag = options.isRemote ? "--remote" : "--local";
  const workDir = await mkdtemp(join(tmpdir(), "phoneaway-seed-"));

  try {
    const sqlPath = join(workDir, "seed.sql");
    const menuJsonPath = join(workDir, "menu.v1.json");
    const kvMenuPath = join(workDir, "kv-menu.json");

    await writeFile(sqlPath, plan.d1Sql, "utf8");
    await writeFile(menuJsonPath, JSON.stringify(plan.kvMenuValue.menu, null, 2), "utf8");
    await writeFile(kvMenuPath, JSON.stringify(plan.kvMenuValue), "utf8");

    runWrangler(["d1", "execute", "phoneaway-staging-db", targetFlag, "--file", sqlPath]);

    if (options.withR2) {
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

    console.log(`Staging seed complete for ${plan.restaurant.name} (${options.isRemote ? "remote" : "local"}).`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function seedPicker(options: {
  twilioNumberE164: string;
  twilioNumberSid: string | null;
  isRemote: boolean;
  isDryRun: boolean;
}): Promise<void> {
  const catalog = await loadRestaurantCatalogConfig();
  const group = catalog.pickerGroups[0];
  if (!group) throw new Error("data/restaurants.json has no pickerGroups");
  const anchor = catalog.restaurants[0];
  if (!anchor) throw new Error("data/restaurants.json has no restaurants");

  const nowIso = new Date().toISOString();
  const sql = [
    buildPickerSeedSql(catalog, nowIso, group.id),
    "",
    buildPickerNumberSql({
      phoneNumberId: "22222222-2222-4222-8222-222222222222",
      anchorRestaurantId: anchor.restaurantId,
      pickerGroupId: group.id,
      e164: options.twilioNumberE164,
      providerSid: options.twilioNumberSid,
      nowIso,
    }),
  ].join("\n");

  if (options.isDryRun) {
    console.log("\n--- DRY RUN: picker SQL ---\n" + sql);
    return;
  }

  const targetFlag = options.isRemote ? "--remote" : "--local";
  const workDir = await mkdtemp(join(tmpdir(), "phoneaway-picker-seed-"));
  try {
    const sqlPath = join(workDir, "picker-seed.sql");
    await writeFile(sqlPath, sql, "utf8");
    runWrangler(["d1", "execute", "phoneaway-staging-db", targetFlag, "--file", sqlPath]);
    console.log(`Picker mapping seeded for ${options.twilioNumberE164} (${options.isRemote ? "remote" : "local"}).`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isRemote = args.includes("--remote");
  const isDryRun = args.includes("--dry-run");
  const withR2 = args.includes("--with-r2");
  const seedAll = args.includes("--all");
  const seedPickerFlag = args.includes("--picker");
  const menuArg = getArg(args, "--menu") ?? "data/menus/test-restaurant-menu.v1.json";
  const transferE164 = getArg(args, "--transfer-e164") ?? null;
  const twilioNumberE164 = getArg(args, "--twilio-number") ?? null;
  const twilioNumberSid = getArg(args, "--twilio-sid") ?? null;
  const validatedBy = getArg(args, "--validated-by") ?? "staging-seed-cli";

  if (seedAll) {
    const catalog = await loadRestaurantCatalogConfig();
    for (const restaurant of catalog.restaurants) {
      await seedOneMenu({
        menuPath: restaurant.menuFile,
        validatedBy,
        transferE164,
        twilioNumberE164: seedPickerFlag ? null : twilioNumberE164,
        twilioNumberSid,
        isRemote,
        isDryRun,
        withR2,
      });
    }
  } else {
    await seedOneMenu({
      menuPath: menuArg,
      validatedBy,
      transferE164,
      twilioNumberE164: seedPickerFlag ? null : twilioNumberE164,
      twilioNumberSid,
      isRemote,
      isDryRun,
      withR2,
    });
  }

  if (seedPickerFlag) {
    if (!twilioNumberE164) {
      throw new Error("--picker requires --twilio-number <+1...>");
    }
    await seedPicker({
      twilioNumberE164,
      twilioNumberSid,
      isRemote,
      isDryRun,
    });
  }
}

main().catch((err) => {
  console.error("Staging seed failed:", err);
  process.exit(1);
});
