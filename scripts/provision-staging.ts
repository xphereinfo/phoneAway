import { execFileSync } from "node:child_process";

/**
 * Idempotent staging resource provisioning script for the existing XphereInfo Cloudflare account
 * (D1, D3, PA-009, PA-011).
 *
 * Rules enforced:
 * - Free Cloudflare allowance only (never enables Workers Paid or modifies billing).
 * - Only creates/inspects `phoneaway-staging-*` resources; never modifies Tap Away or domains.
 * - Requires Wrangler auth (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, or `wrangler login`).
 */

const D1_NAME = "phoneaway-staging-db";
const KV_TITLE = "phoneaway-staging-kv";
const R2_NAME = "phoneaway-staging-media";

function runWranglerCapture(args: string[]): string {
  return execFileSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runWranglerInherit(args: string[]): void {
  console.log(`> npx wrangler ${args.join(" ")}`);
  execFileSync("npx", ["wrangler", ...args], { stdio: "inherit" });
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");

  console.log("Checking Cloudflare authentication (`wrangler whoami`)...");
  try {
    const whoami = runWranglerCapture(["whoami"]);
    console.log(whoami.trim());
  } catch (err) {
    console.error(
      "Not authenticated to Cloudflare. Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (scoped to the existing XphereInfo account) and re-run."
    );
    if (err instanceof Error && err.message) {
      console.error(err.message);
    }
    process.exit(1);
  }

  if (dryRun) {
    console.log(
      `Dry run complete. Would ensure D1 "${D1_NAME}", KV "${KV_TITLE}", R2 "${R2_NAME}" exist on the authenticated account.`
    );
    return;
  }

  // 1. D1 database (idempotent lookup before create)
  const d1ListRaw = runWranglerCapture(["d1", "list", "--json"]);
  const d1List = parseJsonSafe<Array<{ uuid: string; name: string }>>(d1ListRaw) ?? [];
  let db = d1List.find((item) => item.name === D1_NAME);
  if (!db) {
    console.log(`Creating D1 database "${D1_NAME}"...`);
    runWranglerInherit(["d1", "create", D1_NAME]);
    const refreshed = parseJsonSafe<Array<{ uuid: string; name: string }>>(
      runWranglerCapture(["d1", "list", "--json"])
    ) ?? [];
    db = refreshed.find((item) => item.name === D1_NAME);
  } else {
    console.log(`Reusing existing D1 database "${D1_NAME}" (${db.uuid}).`);
  }

  // 2. KV namespace (idempotent lookup before create)
  const kvListRaw = runWranglerCapture(["kv", "namespace", "list"]);
  const kvList = parseJsonSafe<Array<{ id: string; title: string }>>(kvListRaw) ?? [];
  let kv = kvList.find((item) => item.title === KV_TITLE || item.title.endsWith(`-${KV_TITLE}`));
  if (!kv) {
    console.log(`Creating KV namespace "${KV_TITLE}"...`);
    runWranglerInherit(["kv", "namespace", "create", KV_TITLE]);
    const refreshed = parseJsonSafe<Array<{ id: string; title: string }>>(
      runWranglerCapture(["kv", "namespace", "list"])
    ) ?? [];
    kv = refreshed.find((item) => item.title === KV_TITLE || item.title.endsWith(`-${KV_TITLE}`));
  } else {
    console.log(`Reusing existing KV namespace "${kv.title}" (${kv.id}).`);
  }

  // 3. R2 bucket (idempotent lookup before create)
  let r2Exists = false;
  try {
    const r2List = runWranglerCapture(["r2", "bucket", "list"]);
    r2Exists = r2List.includes(R2_NAME);
  } catch {
    r2Exists = false;
  }
  if (!r2Exists) {
    console.log(`Creating R2 bucket "${R2_NAME}"...`);
    runWranglerInherit(["r2", "bucket", "create", R2_NAME]);
  } else {
    console.log(`Reusing existing R2 bucket "${R2_NAME}".`);
  }

  console.log("\n=== Staging Resource IDs for wrangler.jsonc ===");
  console.log(`D1 database_id : ${db?.uuid ?? "(not found — check wrangler d1 list)"}`);
  console.log(`KV id          : ${kv?.id ?? "(not found — check wrangler kv namespace list)"}`);
  console.log(`R2 bucket_name : ${R2_NAME}`);
  console.log(
    "\nNext steps:\n" +
      "1. Update `database_id` and `kv_namespaces[0].id` in wrangler.jsonc.\n" +
      "2. Run `npx wrangler d1 migrations apply phoneaway-staging-db --remote`.\n" +
      "3. Set secrets via `wrangler secret put`: STREAM_TOKEN_SECRET, CALLER_HASH_SALT, and (once Twilio is ready) TWILIO_AUTH_TOKEN.\n" +
      "4. Run `npm run seed:staging` and `npx wrangler deploy` (staging only)."
  );
}

main().catch((err) => {
  console.error("Staging provisioning failed:", err);
  process.exit(1);
});
