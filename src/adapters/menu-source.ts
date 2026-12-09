import type { MenuSnapshotV1 } from "../types/menu.js";

/**
 * Menu source adapter boundary (Section 6.2, Table 10 & Section 11).
 * The menu is never stored on the Twilio number; it is a versioned `menu.v1` snapshot
 * loaded per restaurant at call start.
 * Today: versioned snapshot loaded into phoneAway KV/R2/D1.
 * Later: Tap Away published snapshot (`menu.published.v1`).
 */
export interface ActiveMenuSnapshot {
  snapshotId: string;
  checksum: string;
  menu: MenuSnapshotV1;
}

export interface MenuSourceAdapter {
  readonly name: string;
  activeSnapshot(restaurantId: string): Promise<ActiveMenuSnapshot | null>;
}
