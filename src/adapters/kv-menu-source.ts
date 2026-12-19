import { warmMenuMatchIndex } from "../menu/menu-match-index.js";
import type { ActiveMenuSnapshot, MenuSourceAdapter } from "./menu-source.js";
import type { MenuSnapshotV1 } from "../types/menu.js";

/**
 * KV + optional D1/R2 menu snapshot adapter (Section 6.1, 6.3, 11.1).
 * Key convention: `{restaurantId}:menu:active` (every KV key starts with restaurant_id).
 * When R2 is not bound on the account yet, reads the active `menu.v1` snapshot directly from KV.
 */
export class KvD1MenuSourceAdapter implements MenuSourceAdapter {
  readonly name = "kv-d1-menu-source";

  constructor(
    private readonly kv: KVNamespace,
    private readonly db: D1Database,
    private readonly r2?: R2Bucket
  ) {}

  async activeSnapshot(restaurantId: string): Promise<ActiveMenuSnapshot | null> {
    const kvKey = `${restaurantId}:menu:active`;
    const cached = await this.kv.get(kvKey, "json");
    if (cached && typeof cached === "object" && "menu" in cached) {
      const active = cached as ActiveMenuSnapshot;
      if (active.menu) warmMenuMatchIndex(active.menu);
      return active;
    }

    // Fallback to D1 + R2 only when an R2 binding is configured
    if (!this.r2) {
      return null;
    }

    const row = await this.db
      .prepare(
        `SELECT id, checksum, r2_key
         FROM menu_snapshot
         WHERE restaurant_id = ? AND is_active = 1
         LIMIT 1`
      )
      .bind(restaurantId)
      .first<{ id: string; checksum: string; r2_key: string }>();

    if (!row) return null;

    const obj = await this.r2.get(row.r2_key);
    if (!obj) return null;

    const menu = (await obj.json()) as MenuSnapshotV1;
    warmMenuMatchIndex(menu);
    const active: ActiveMenuSnapshot = {
      snapshotId: row.id,
      checksum: row.checksum,
      menu,
    };

    // Warm KV cache for subsequent calls
    await this.kv.put(kvKey, JSON.stringify(active));
    return active;
  }
}
