/**
 * Versioned menu snapshot schema (`menu.v1`) matching Section 11.1 and the Tap Away menu model.
 * Money is strictly integer cents.
 */

export interface MenuCategory {
  id: string;
  name: string;
  description?: string;
  sortOrder: number;
}

export interface MenuItemSize {
  id: string;
  name: string;
  priceCents: number;
  available: boolean;
  is86: boolean;
}

export interface ModifierOption {
  id: string;
  name: string;
  priceCents: number;
  available: boolean;
  is86: boolean;
  allergens?: string[];
  spokenNicknames?: string[];
}

export interface ModifierGroup {
  id: string;
  name: string;
  min: number;
  max: number;
  defaultOptionIds: string[];
  options: ModifierOption[];
}

export interface MenuItem {
  id: string;
  categoryId: string;
  name: string;
  description: string;
  /** Integer cents when the item does not use `sizes`. Undefined when `sizes` is present. */
  priceCents?: number;
  /** Required size choices (each with its own integer-cent price). */
  sizes?: MenuItemSize[];
  modifierGroupIds: string[];
  allergens: string[];
  /** Owner-written allergen statement read verbatim by the agent (Section 9). */
  allergenText: string;
  dietaryTags: string[];
  available: boolean;
  is86: boolean;
  allowNotes: boolean;
  spokenNicknames: string[];
}

export interface MenuSnapshotV1 {
  schema: "menu.v1";
  version: number;
  restaurantId: string;
  restaurantName: string;
  currency: "USD";
  taxRateBps: number;
  publishedAt: string; // UTC ISO-8601
  categories: MenuCategory[];
  modifierGroups: ModifierGroup[];
  items: MenuItem[];
}
