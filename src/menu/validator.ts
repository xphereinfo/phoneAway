import type { MenuSnapshotV1 } from "../types/menu.js";

export interface MenuValidationOptions {
  /** Minimum item count requirement (e.g., 50 for the test menu per D4). */
  minItems?: number;
  /** Maximum item count requirement (e.g., 100 for the test menu per D4). */
  maxItems?: number;
}

export interface MenuValidationResult {
  valid: boolean;
  errors: string[];
  summary: {
    itemCount: number;
    categoryCount: number;
    modifierGroupCount: number;
    itemsWithSizes: number;
    itemsWithModifiers: number;
    unavailableOr86Count: number;
  };
}

const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Validates a `menu.v1` snapshot per Section 11.1 of the phoneAway architecture:
 * - schema === "menu.v1", version >= 1, valid UTC publishedAt
 * - every item has valid integer-cent price OR non-empty sizes with integer-cent prices (never both)
 * - no duplicate category, modifier group, or item IDs/names
 * - no empty required modifier groups (must have at least `min` available non-86 options)
 * - modifier group min/max/defaultOptionIds are valid
 * - all categoryId and modifierGroupIds references exist
 * - allergenText is a string on every item
 */
export function validateMenuSnapshot(
  raw: unknown,
  options: MenuValidationOptions = {}
): MenuValidationResult {
  const errors: string[] = [];
  const summary = {
    itemCount: 0,
    categoryCount: 0,
    modifierGroupCount: 0,
    itemsWithSizes: 0,
    itemsWithModifiers: 0,
    unavailableOr86Count: 0,
  };

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["Menu snapshot must be a JSON object."], summary };
  }

  const snapshot = raw as Partial<MenuSnapshotV1>;

  if (snapshot.schema !== "menu.v1") {
    errors.push(`Invalid schema: expected "menu.v1", got ${JSON.stringify(snapshot.schema)}.`);
  }
  if (typeof snapshot.version !== "number" || !Number.isInteger(snapshot.version) || snapshot.version < 1) {
    errors.push(`Invalid version: expected positive integer, got ${JSON.stringify(snapshot.version)}.`);
  }
  if (!isNonEmptyString(snapshot.restaurantId)) {
    errors.push("restaurantId must be a non-empty string.");
  }
  if (!isNonEmptyString(snapshot.restaurantName)) {
    errors.push("restaurantName must be a non-empty string.");
  }
  if (snapshot.currency !== "USD") {
    errors.push(`Invalid currency: expected "USD", got ${JSON.stringify(snapshot.currency)}.`);
  }
  if (!isNonNegativeInt(snapshot.taxRateBps) || snapshot.taxRateBps > 10000) {
    errors.push("taxRateBps must be an integer between 0 and 10000.");
  }
  if (!isNonEmptyString(snapshot.publishedAt) || !ISO_UTC_REGEX.test(snapshot.publishedAt)) {
    errors.push("publishedAt must be a UTC ISO-8601 timestamp ending in Z.");
  }

  // Categories
  const categoryIds = new Set<string>();
  const categoryNames = new Set<string>();
  if (!Array.isArray(snapshot.categories) || snapshot.categories.length === 0) {
    errors.push("categories must be a non-empty array.");
  } else {
    summary.categoryCount = snapshot.categories.length;
    for (const [idx, cat] of snapshot.categories.entries()) {
      if (!cat || typeof cat !== "object") {
        errors.push(`categories[${idx}] must be an object.`);
        continue;
      }
      if (!isNonEmptyString(cat.id)) {
        errors.push(`categories[${idx}].id must be a non-empty string.`);
      } else if (categoryIds.has(cat.id)) {
        errors.push(`Duplicate category id: "${cat.id}".`);
      } else {
        categoryIds.add(cat.id);
      }

      if (!isNonEmptyString(cat.name)) {
        errors.push(`categories[${idx}].name must be a non-empty string.`);
      } else {
        const norm = normalizeName(cat.name);
        if (categoryNames.has(norm)) {
          errors.push(`Duplicate category name: "${cat.name}".`);
        } else {
          categoryNames.add(norm);
        }
      }

      if (!isNonNegativeInt(cat.sortOrder)) {
        errors.push(`categories[${idx}].sortOrder must be a non-negative integer.`);
      }
    }
  }

  // Modifier groups
  const modifierGroupIds = new Set<string>();
  if (!Array.isArray(snapshot.modifierGroups)) {
    errors.push("modifierGroups must be an array.");
  } else {
    summary.modifierGroupCount = snapshot.modifierGroups.length;
    for (const [gIdx, group] of snapshot.modifierGroups.entries()) {
      if (!group || typeof group !== "object") {
        errors.push(`modifierGroups[${gIdx}] must be an object.`);
        continue;
      }
      if (!isNonEmptyString(group.id)) {
        errors.push(`modifierGroups[${gIdx}].id must be a non-empty string.`);
      } else if (modifierGroupIds.has(group.id)) {
        errors.push(`Duplicate modifier group id: "${group.id}".`);
      } else {
        modifierGroupIds.add(group.id);
      }

      if (!isNonEmptyString(group.name)) {
        errors.push(`modifierGroups[${gIdx}].name must be a non-empty string.`);
      }
      if (!isNonNegativeInt(group.min)) {
        errors.push(`modifierGroups[${gIdx}] ("${group.id}"): min must be a non-negative integer.`);
      }
      if (!isNonNegativeInt(group.max) || (typeof group.min === "number" && group.max < group.min)) {
        errors.push(`modifierGroups[${gIdx}] ("${group.id}"): max must be an integer >= min.`);
      }

      const optionIds = new Set<string>();
      const optionNames = new Set<string>();
      let availableOptionCount = 0;

      if (!Array.isArray(group.options) || group.options.length === 0) {
        errors.push(`modifierGroups[${gIdx}] ("${group.id}"): options must be a non-empty array.`);
      } else {
        for (const [oIdx, opt] of group.options.entries()) {
          if (!opt || typeof opt !== "object") {
            errors.push(`modifierGroups[${gIdx}].options[${oIdx}] must be an object.`);
            continue;
          }
          if (!isNonEmptyString(opt.id)) {
            errors.push(`modifierGroups[${gIdx}].options[${oIdx}].id must be a non-empty string.`);
          } else if (optionIds.has(opt.id)) {
            errors.push(`Duplicate option id "${opt.id}" in modifier group "${group.id}".`);
          } else {
            optionIds.add(opt.id);
          }

          if (!isNonEmptyString(opt.name)) {
            errors.push(`modifierGroups[${gIdx}].options[${oIdx}].name must be a non-empty string.`);
          } else {
            const norm = normalizeName(opt.name);
            if (optionNames.has(norm)) {
              errors.push(`Duplicate option name "${opt.name}" in modifier group "${group.id}".`);
            } else {
              optionNames.add(norm);
            }
          }

          if (!isNonNegativeInt(opt.priceCents)) {
            errors.push(
              `Modifier option "${opt.id}" in group "${group.id}" must have integer priceCents >= 0.`
            );
          }
          if (typeof opt.available !== "boolean" || typeof opt.is86 !== "boolean") {
            errors.push(
              `Modifier option "${opt.id}" in group "${group.id}" must have boolean available and is86.`
            );
          }
          if (opt.available && !opt.is86) {
            availableOptionCount++;
          }
        }
      }

      if (typeof group.min === "number" && group.min > 0 && availableOptionCount < group.min) {
        errors.push(
          `Required modifier group "${group.id}" requires min=${group.min} options, but only ${availableOptionCount} available non-86 option(s) exist.`
        );
      }

      if (!Array.isArray(group.defaultOptionIds)) {
        errors.push(`modifierGroups[${gIdx}] ("${group.id}"): defaultOptionIds must be an array.`);
      } else {
        if (typeof group.max === "number" && group.defaultOptionIds.length > group.max) {
          errors.push(
            `Modifier group "${group.id}" has ${group.defaultOptionIds.length} defaults, exceeding max=${group.max}.`
          );
        }
        for (const defId of group.defaultOptionIds) {
          if (!optionIds.has(defId)) {
            errors.push(
              `Modifier group "${group.id}" defaultOptionId "${defId}" does not match any option in the group.`
            );
          }
        }
      }
    }
  }

  // Items
  const itemIds = new Set<string>();
  const itemNames = new Set<string>();

  if (!Array.isArray(snapshot.items) || snapshot.items.length === 0) {
    errors.push("items must be a non-empty array.");
  } else {
    summary.itemCount = snapshot.items.length;

    if (options.minItems !== undefined && snapshot.items.length < options.minItems) {
      errors.push(
        `Menu has ${snapshot.items.length} items, which is fewer than the required minimum of ${options.minItems}.`
      );
    }
    if (options.maxItems !== undefined && snapshot.items.length > options.maxItems) {
      errors.push(
        `Menu has ${snapshot.items.length} items, which exceeds the allowed maximum of ${options.maxItems}.`
      );
    }

    for (const [idx, item] of snapshot.items.entries()) {
      if (!item || typeof item !== "object") {
        errors.push(`items[${idx}] must be an object.`);
        continue;
      }

      if (!isNonEmptyString(item.id)) {
        errors.push(`items[${idx}].id must be a non-empty string.`);
      } else if (itemIds.has(item.id)) {
        errors.push(`Duplicate item id: "${item.id}".`);
      } else {
        itemIds.add(item.id);
      }

      if (!isNonEmptyString(item.name)) {
        errors.push(`items[${idx}].name must be a non-empty string.`);
      } else {
        const norm = normalizeName(item.name);
        if (itemNames.has(norm)) {
          errors.push(`Duplicate item name: "${item.name}".`);
        } else {
          itemNames.add(norm);
        }
      }

      if (!isNonEmptyString(item.categoryId) || !categoryIds.has(item.categoryId)) {
        errors.push(`Item "${item.id}" references unknown categoryId "${item.categoryId}".`);
      }

      if (!isNonEmptyString(item.description)) {
        errors.push(`Item "${item.id}" must have a non-empty description.`);
      }

      const hasPrice = item.priceCents !== undefined;
      const hasSizes = item.sizes !== undefined;

      if (!hasPrice && !hasSizes) {
        errors.push(`Item "${item.id}" must define either priceCents or sizes.`);
      } else if (hasPrice && hasSizes) {
        errors.push(`Item "${item.id}" cannot define both priceCents and sizes.`);
      } else if (hasPrice) {
        if (!isNonNegativeInt(item.priceCents)) {
          errors.push(`Item "${item.id}" priceCents must be an integer >= 0.`);
        }
      } else if (hasSizes) {
        if (!Array.isArray(item.sizes) || item.sizes.length === 0) {
          errors.push(`Item "${item.id}" sizes must be a non-empty array.`);
        } else {
          summary.itemsWithSizes++;
          const sizeIds = new Set<string>();
          const sizeNames = new Set<string>();
          for (const size of item.sizes) {
            if (!isNonEmptyString(size.id)) {
              errors.push(`Item "${item.id}" has a size with missing id.`);
            } else if (sizeIds.has(size.id)) {
              errors.push(`Item "${item.id}" has duplicate size id "${size.id}".`);
            } else {
              sizeIds.add(size.id);
            }
            if (!isNonEmptyString(size.name)) {
              errors.push(`Item "${item.id}" has a size with missing name.`);
            } else {
              const norm = normalizeName(size.name);
              if (sizeNames.has(norm)) {
                errors.push(`Item "${item.id}" has duplicate size name "${size.name}".`);
              } else {
                sizeNames.add(norm);
              }
            }
            if (!isNonNegativeInt(size.priceCents)) {
              errors.push(
                `Item "${item.id}" size "${size.id}" must have integer priceCents >= 0.`
              );
            }
            if (typeof size.available !== "boolean" || typeof size.is86 !== "boolean") {
              errors.push(
                `Item "${item.id}" size "${size.id}" must have boolean available and is86.`
              );
            }
          }
        }
      }

      if (!Array.isArray(item.modifierGroupIds)) {
        errors.push(`Item "${item.id}" modifierGroupIds must be an array.`);
      } else {
        if (item.modifierGroupIds.length > 0) {
          summary.itemsWithModifiers++;
        }
        const seenGroups = new Set<string>();
        for (const groupId of item.modifierGroupIds) {
          if (!modifierGroupIds.has(groupId)) {
            errors.push(`Item "${item.id}" references unknown modifierGroupId "${groupId}".`);
          }
          if (seenGroups.has(groupId)) {
            errors.push(`Item "${item.id}" lists duplicate modifierGroupId "${groupId}".`);
          }
          seenGroups.add(groupId);
        }
      }

      if (!Array.isArray(item.allergens)) {
        errors.push(`Item "${item.id}" allergens must be an array.`);
      }
      if (typeof item.allergenText !== "string") {
        errors.push(`Item "${item.id}" allergenText must be a string.`);
      }
      if (!Array.isArray(item.dietaryTags)) {
        errors.push(`Item "${item.id}" dietaryTags must be an array.`);
      }
      if (typeof item.available !== "boolean" || typeof item.is86 !== "boolean") {
        errors.push(`Item "${item.id}" available and is86 must be booleans.`);
      }
      if (!item.available || item.is86) {
        summary.unavailableOr86Count++;
      }
      if (typeof item.allowNotes !== "boolean") {
        errors.push(`Item "${item.id}" allowNotes must be a boolean.`);
      }
      if (!Array.isArray(item.spokenNicknames)) {
        errors.push(`Item "${item.id}" spokenNicknames must be an array.`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    summary,
  };
}

/**
 * Computes a deterministic SHA-256 hex checksum of a menu snapshot using Web Crypto.
 */
export async function computeMenuChecksum(snapshot: MenuSnapshotV1): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(snapshot));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
