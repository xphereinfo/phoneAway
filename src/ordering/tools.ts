import type { LlmToolCall, LlmToolDefinition } from "../adapters/llm.js";
import type { OrderSinkAdapter } from "../adapters/order-sink.js";
import {
  checkOpeningHours,
  computeImmediatePickupTime,
  getNextOpeningWindows,
  validateScheduledPickupTime,
} from "../menu/hours.js";
import { searchMenu } from "../menu/menu-search.js";
import { formatPriceSpoken } from "../menu/spoken-format.js";
import type { CallStore } from "../storage/call-store.js";
import type { Cart, CartItem, ConfirmedOrder, Restaurant } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";
import { DeterministicOrderEngine } from "./order-engine.js";
import { buildReadbackScript, computeCartFingerprint } from "./readback.js";

function computeAddItemSignature(item: CartItem): string {
  const sortedMods = [...item.modifiers]
    .map((m) => `${m.modifierGroupId}:${m.modifierOptionId}`)
    .sort()
    .join(",");
  const normNote = (item.note ?? "").trim().toLowerCase();
  return `${item.itemRef}|${item.sizeId ?? ""}|${item.qty}|${sortedMods}|${normNote}`;
}

function canonicalizeArgValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.trim().toLowerCase();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeArgValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeArgValue(v);
      }
    }
    return out;
  }
  return value;
}

function computeToolCallCacheKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(canonicalizeArgValue(args))}`;
}

/**
 * The 11 order-capture tools specified in Section 7, Table 12, Step 7:
 * search_menu, add_item, change_item, remove_item, get_cart, set_name,
 * set_pickup_time, read_back, confirm_order, transfer, end_call.
 */
export const ORDER_TOOL_DEFINITIONS: LlmToolDefinition[] = [
  {
    name: "search_menu",
    description: "Search the active menu snapshot for items, sizes, prices, allergens, or availability.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Item name, nickname, ingredient, or category." },
      },
      required: ["query"],
    },
  },
  {
    name: "add_item",
    description: "Validate and add an item (with optional size, modifiers, quantity, and note) to the cart.",
    parameters: {
      type: "object",
      properties: {
        item: { type: "string", description: "Menu item ID, name, or spoken nickname." },
        size: { type: "string", description: "Size name or ID when the item has sizes." },
        qty: { type: "integer", minimum: 1, description: "Quantity (default 1)." },
        confirmed_large_qty: {
          type: "boolean",
          description: "True only after the caller explicitly confirmed a quantity > 5.",
        },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Modifier option names or IDs.",
        },
        use_defaults: {
          type: "boolean",
          description: "Fill unspecified required modifier groups with menu defaults if caller accepted.",
        },
        note: { type: "string", description: "Short kitchen or allergy note if allowed by menu." },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key to prevent duplicate additions of the same request.",
        },
      },
      required: ["item"],
    },
  },
  {
    name: "change_item",
    description: "Modify an existing item in the cart (size, quantity, modifiers, swap item, or kitchen note).",
    parameters: {
      type: "object",
      properties: {
        line_id: { type: "string", description: "Cart line ID to update." },
        match_item: { type: "string", description: "Existing item name in cart if line_id is omitted." },
        new_item: { type: "string", description: "Replacement item name if swapping items." },
        size: { type: "string", description: "Updated size name or ID." },
        qty: { type: "integer", minimum: 1, description: "Updated quantity." },
        confirmed_large_qty: { type: "boolean" },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Full updated list of modifier option names/IDs.",
        },
        use_defaults: { type: "boolean" },
        note: { type: "string", description: "Updated kitchen or allergy note." },
      },
    },
  },
  {
    name: "remove_item",
    description: "Remove an item line from the cart (or reduce its quantity).",
    parameters: {
      type: "object",
      properties: {
        line_id: { type: "string", description: "Cart line ID to remove." },
        match_item: { type: "string", description: "Item name in cart if line_id is omitted." },
        qty_to_remove: { type: "integer", minimum: 1, description: "Optional partial quantity to remove." },
      },
    },
  },
  {
    name: "get_cart",
    description: "Inspect the current cart items and code-computed subtotal, tax, and total.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "set_name",
    description: "Record the caller's first name for the pickup ticket.",
    parameters: {
      type: "object",
      properties: {
        first_name: { type: "string", description: "Caller's first name." },
      },
      required: ["first_name"],
    },
  },
  {
    name: "set_pickup_time",
    description:
      "Set either immediate pickup (when open) or a scheduled pickup time inside opening hours (D7).",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["asap", "scheduled"] },
        local_date: { type: "string", description: "YYYY-MM-DD in restaurant local timezone." },
        local_time: { type: "string", description: "HH:MM (24-hour) in restaurant local timezone." },
        pickup_at_utc: { type: "string", description: "Optional UTC ISO-8601 timestamp." },
      },
    },
  },
  {
    name: "read_back",
    description:
      "Generate the authoritative code-computed read-back script with exact item prices, subtotal, tax, total, name, and pickup time.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "confirm_order",
    description:
      "Idempotently confirm and submit the order after read_back has been delivered and the caller said yes. Do not call end_call in the same turn.",
    parameters: {
      type: "object",
      properties: {
        caller_confirmed: {
          type: "boolean",
          description: "Must be true after caller confirms the read-back.",
        },
      },
      required: ["caller_confirmed"],
    },
  },
  {
    name: "transfer",
    description: "Transfer the caller immediately to restaurant staff.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short transfer reason code." },
      },
      required: ["reason"],
    },
  },
  {
    name: "end_call",
    description:
      "Politely end the call ONLY after the caller says goodbye or confirms they need nothing else. Never call end_call in the same turn as confirm_order.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
    },
  },
];

export interface ToolExecutionResult {
  toolCallId: string;
  name: string;
  ok: boolean;
  data: Record<string, unknown>;
  /** Exact spoken script that MUST be spoken verbatim (e.g. code-generated read-back). */
  mandatorySpokenText?: string;
  /** Signal to CallSessionCore to initiate transfer or hangup after speaking. */
  controlAction?: { type: "transfer"; reason: string } | { type: "end_call"; reason: string };
}

export interface OrderToolExecutorDeps {
  callId: string;
  restaurant: Restaurant;
  menuSnapshotId: string;
  menu: MenuSnapshotV1;
  engine: DeterministicOrderEngine;
  store: CallStore;
  orderSink: OrderSinkAdapter;
  callbackHash: string | null;
  nowMs?: () => number;
}

/**
 * Deterministic tool executor for a single call session (PA-006, Section 7 & 9).
 * Owns the call's `Cart`, enforces read-back before confirmation, guarantees idempotent
 * `confirm_order`, and saves unconfirmed drafts on dropped calls without submitting them.
 */
export class OrderToolExecutor {
  private readonly cart: Cart;
  private readonly nowMs: () => number;
  private spokenPickupTime: string | null = null;
  private lastReadbackFingerprint: string | null = null;
  private confirmedOrder: ConfirmedOrder | null = null;
  private confirmedOrderSequence = 1;
  private currentTurnId: string | number = 0;
  private readonly turnAddedSignatures = new Map<string, string>();
  private readonly turnToolResults = new Map<string, ToolExecutionResult>();
  private readonly seenAddIdempotencyKeys = new Map<string, string>();

  constructor(private readonly deps: OrderToolExecutorDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.cart = {
      restaurantId: deps.restaurant.id,
      menuSnapshotId: deps.menuSnapshotId,
      items: [],
      customerFirstName: null,
      pickupAt: null,
      isScheduled: false,
    };
  }

  /**
   * Advances the active caller turn for same-turn duplicate tool-call protection.
   * Callers genuinely repeating a request in a later turn are never blocked.
   */
  beginCallerTurn(turnId: string | number): void {
    if (this.currentTurnId !== turnId) {
      this.currentTurnId = turnId;
      this.turnAddedSignatures.clear();
      this.turnToolResults.clear();
    }
  }

  private invalidateCartReadCaches(): void {
    for (const key of this.turnToolResults.keys()) {
      if (key.startsWith("get_cart:") || key.startsWith("read_back:")) {
        this.turnToolResults.delete(key);
      }
    }
  }

  getCart(): Cart {
    return this.cart;
  }

  getConfirmedOrder(): ConfirmedOrder | null {
    return this.confirmedOrder;
  }

  isAwaitingReadbackConfirmation(): boolean {
    if (!this.lastReadbackFingerprint || this.cart.items.length === 0 || this.confirmedOrder) {
      return false;
    }
    return this.lastReadbackFingerprint === computeCartFingerprint(this.cart);
  }

  getCheckoutState(nowMs?: number):
    | "empty"
    | "needs_name"
    | "needs_pickup_time"
    | "needs_readback"
    | "awaiting_confirmation"
    | "confirmed" {
    if (this.confirmedOrder) return "confirmed";
    if (this.cart.items.length === 0) return "empty";
    if (this.isAwaitingReadbackConfirmation()) return "awaiting_confirmation";
    if (!this.cart.customerFirstName) return "needs_name";
    if (!this.cart.pickupAt) {
      const hours = checkOpeningHours(
        this.deps.restaurant.hours,
        this.deps.restaurant.holidayHours,
        this.deps.restaurant.timezone,
        new Date(nowMs ?? this.nowMs())
      );
      if (!hours.acceptsImmediatePickup) return "needs_pickup_time";
    }
    return "needs_readback";
  }

  private parseCallerConfirmed(args: Record<string, unknown>): boolean {
    const raw =
      args["caller_confirmed"] !== undefined ? args["caller_confirmed"] : args["confirmed"];
    if (raw === false) return false;
    if (raw === true) return true;
    if (typeof raw === "string") {
      const norm = raw.trim().toLowerCase();
      if (norm === "false" || norm === "no" || norm === "0") return false;
      if (norm === "true" || norm === "yes" || norm === "1") return true;
    }
    // If the model called confirm_order({}) with omitted argument right after read_back,
    // treat as confirmed rather than looping on CONFIRMATION_REQUIRED.
    if (raw === undefined && this.isAwaitingReadbackConfirmation()) {
      return true;
    }
    return false;
  }

  private invalidateReadback(): void {
    this.lastReadbackFingerprint = null;
  }

  private findCartLineIndex(lineId?: string, matchItem?: string): number {
    if (lineId) {
      const idx = this.cart.items.findIndex((l) => l.lineId === lineId);
      if (idx >= 0) return idx;
    }
    if (matchItem) {
      const q = matchItem.trim().toLowerCase();
      const idx = this.cart.items.findIndex(
        (l) =>
          l.nameCopy.toLowerCase().includes(q) ||
          q.includes(l.nameCopy.toLowerCase()) ||
          l.itemRef === matchItem.trim()
      );
      if (idx >= 0) return idx;
    }
    return -1;
  }

  async execute(
    call: LlmToolCall,
    context?: { turnId?: string | number }
  ): Promise<ToolExecutionResult> {
    if (context?.turnId !== undefined) {
      this.beginCallerTurn(context.turnId);
    }

    const args = call.arguments ?? {};

    // Per-turn duplicate guard for every tool (add_item has its own canonical-item &
    // idempotency_key guard; confirm_order has its own DB-backed idempotency guard).
    const useGeneralTurnCache = call.name !== "add_item" && call.name !== "confirm_order";
    const cacheKey = useGeneralTurnCache ? computeToolCallCacheKey(call.name, args) : null;
    if (cacheKey && this.turnToolResults.has(cacheKey)) {
      const cached = this.turnToolResults.get(cacheKey)!;
      return {
        ...cached,
        toolCallId: call.id,
        data: {
          ...cached.data,
          deduplicated: true,
          duplicateReason: "duplicate_tool_in_turn",
        },
      };
    }

    let result: ToolExecutionResult;
    switch (call.name) {
      case "search_menu":
        result = this.handleSearchMenu(call.id, String(args["query"] ?? ""));
        break;
      case "add_item":
        result = this.handleAddItem(call.id, args);
        break;
      case "change_item":
        result = this.handleChangeItem(call.id, args);
        break;
      case "remove_item":
        result = this.handleRemoveItem(call.id, args);
        break;
      case "get_cart":
        result = this.handleGetCart(call.id);
        break;
      case "set_name":
        result = this.handleSetName(call.id, String(args["first_name"] ?? ""));
        break;
      case "set_pickup_time":
        result = this.handleSetPickupTime(call.id, args);
        break;
      case "read_back":
        result = this.handleReadBack(call.id);
        break;
      case "confirm_order":
        result = await this.handleConfirmOrder(call.id, this.parseCallerConfirmed(args));
        break;
      case "transfer":
        result = {
          toolCallId: call.id,
          name: "transfer",
          ok: true,
          data: { transferring: true, reason: String(args["reason"] ?? "requested") },
          controlAction: { type: "transfer", reason: String(args["reason"] ?? "requested") },
        };
        break;
      case "end_call":
        result = {
          toolCallId: call.id,
          name: "end_call",
          ok: true,
          data: { ending: true, reason: String(args["reason"] ?? "completed") },
          controlAction: { type: "end_call", reason: String(args["reason"] ?? "completed") },
        };
        break;
      default:
        return {
          toolCallId: call.id,
          name: call.name,
          ok: false,
          data: { error: `Unknown tool "${call.name}".` },
        };
    }

    const mutatedCart =
      result.ok &&
      !result.data["deduplicated"] &&
      (call.name === "add_item" ||
        call.name === "change_item" ||
        call.name === "remove_item" ||
        call.name === "set_name" ||
        call.name === "set_pickup_time");

    if (mutatedCart) {
      this.invalidateCartReadCaches();
    }

    if (cacheKey) {
      this.turnToolResults.set(cacheKey, result);
    }

    return result;
  }

  private handleSearchMenu(toolCallId: string, query: string): ToolExecutionResult {
    const matches = searchMenu(this.deps.menu, query, 6).map((m) => ({
      id: m.item.id,
      name: m.item.name,
      category: m.categoryName,
      available: m.item.available && !m.item.is86,
      is86: m.item.is86,
      sizes: m.item.sizes?.map((s) => ({
        id: s.id,
        name: s.name,
        spokenPrice: formatPriceSpoken(s.priceCents),
        available: s.available && !s.is86,
      })),
      spokenPrice:
        m.item.priceCents !== undefined ? formatPriceSpoken(m.item.priceCents) : undefined,
      allergenText: m.item.allergenText,
      dietaryTags: m.item.dietaryTags,
    }));

    return {
      toolCallId,
      name: "search_menu",
      ok: true,
      data: {
        query,
        matches,
        categories: this.deps.menu.categories.map((c) => c.name),
      },
    };
  }

  private buildDeduplicatedAddResponse(
    toolCallId: string,
    reason: "duplicate_in_turn" | "duplicate_idempotency_key",
    existingLine?: CartItem
  ): ToolExecutionResult {
    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    return {
      toolCallId,
      name: "add_item",
      ok: true,
      data: {
        deduplicated: true,
        duplicateReason: reason,
        message: `${existingLine?.nameCopy ?? "That item"} is already in the cart; returning the current cart without adding a duplicate.`,
        existingLine: existingLine ?? null,
        cart: {
          items: this.cart.items,
          customerFirstName: this.cart.customerFirstName,
          pickupAt: this.cart.pickupAt,
          isScheduled: this.cart.isScheduled,
          spokenPickupTime: this.spokenPickupTime,
        },
        items: this.cart.items,
        quote,
        spokenSubtotal: formatPriceSpoken(quote.subtotalCents),
        spokenTax: formatPriceSpoken(quote.taxCents),
        spokenTotal: formatPriceSpoken(quote.totalCents),
      },
    };
  }

  private handleAddItem(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const idempotencyKey =
      typeof args["idempotency_key"] === "string" && args["idempotency_key"].trim().length > 0
        ? args["idempotency_key"].trim()
        : null;

    if (idempotencyKey && this.seenAddIdempotencyKeys.has(idempotencyKey)) {
      const priorLineId = this.seenAddIdempotencyKeys.get(idempotencyKey);
      const existingLine = priorLineId
        ? this.cart.items.find((l) => l.lineId === priorLineId)
        : undefined;
      return this.buildDeduplicatedAddResponse(
        toolCallId,
        "duplicate_idempotency_key",
        existingLine
      );
    }

    const rawMods = Array.isArray(args["modifiers"])
      ? (args["modifiers"] as unknown[]).map((m) =>
          typeof m === "string"
            ? { optionQuery: m }
            : {
                groupId:
                  typeof (m as Record<string, unknown>)["groupId"] === "string"
                    ? String((m as Record<string, unknown>)["groupId"])
                    : undefined,
                optionQuery: String(
                  (m as Record<string, unknown>)["optionQuery"] ??
                    (m as Record<string, unknown>)["option"] ??
                    ""
                ),
              }
        )
      : [];

    const outcome = this.deps.engine.buildValidatedCartItem(
      {
        itemQuery: String(args["item"] ?? ""),
        sizeQuery: typeof args["size"] === "string" ? args["size"] : undefined,
        qty: typeof args["qty"] === "number" ? args["qty"] : 1,
        confirmedLargeQty: Boolean(args["confirmed_large_qty"]),
        modifiers: rawMods,
        useDefaultsForRequired: Boolean(args["use_defaults"]),
        note: typeof args["note"] === "string" ? args["note"] : undefined,
      },
      this.deps.menu
    );

    if (!outcome.ok || !outcome.item) {
      return {
        toolCallId,
        name: "add_item",
        ok: false,
        data: {
          code: outcome.code,
          message: outcome.message,
          alternatives: outcome.alternatives,
          candidates: outcome.candidates,
          availableSizes: outcome.availableSizes,
          missingGroup: outcome.missingGroup,
        },
      };
    }

    // Same-turn duplicate add_item guard: if an earlier tool call in this caller turn
    // already added the exact same item/size/modifiers/quantity/note (and it is still in
    // the cart), return the current cart without adding a duplicate.
    const signature = computeAddItemSignature(outcome.item);
    const priorLineId = this.turnAddedSignatures.get(signature);
    if (priorLineId) {
      const existingLine = this.cart.items.find((l) => l.lineId === priorLineId);
      if (existingLine) {
        if (idempotencyKey) {
          this.seenAddIdempotencyKeys.set(idempotencyKey, existingLine.lineId);
        }
        return this.buildDeduplicatedAddResponse(toolCallId, "duplicate_in_turn", existingLine);
      }
    }

    // Tentatively push and enforce per-restaurant order size limits (Section 9)
    this.cart.items.push(outcome.item);
    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );

    if (!limitCheck.ok) {
      this.cart.items.pop();
      return {
        toolCallId,
        name: "add_item",
        ok: false,
        data: {
          code: "ORDER_LIMIT_EXCEEDED",
          message: limitCheck.message,
          requiresTransfer: true,
        },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    this.turnAddedSignatures.set(signature, outcome.item.lineId);
    if (idempotencyKey) {
      this.seenAddIdempotencyKeys.set(idempotencyKey, outcome.item.lineId);
    }

    this.invalidateReadback();
    return {
      toolCallId,
      name: "add_item",
      ok: true,
      data: {
        message: outcome.message,
        addedLine: outcome.item,
        quote: limitCheck.quote,
        spokenSubtotal: formatPriceSpoken(limitCheck.quote.subtotalCents),
      },
    };
  }

  private handleChangeItem(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const idx = this.findCartLineIndex(
      typeof args["line_id"] === "string" ? args["line_id"] : undefined,
      typeof args["match_item"] === "string" ? args["match_item"] : undefined
    );

    if (idx < 0) {
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: "LINE_NOT_FOUND",
          message: "I couldn't find that item in your cart. Let me check what's in the cart.",
        },
      };
    }

    const existing = this.cart.items[idx]!;
    const itemQuery =
      typeof args["new_item"] === "string" && args["new_item"].trim()
        ? args["new_item"]
        : existing.itemRef;
    const isSwappingItem =
      typeof args["new_item"] === "string" && args["new_item"].trim().length > 0;

    const sizeQuery =
      typeof args["size"] === "string"
        ? args["size"]
        : isSwappingItem
          ? undefined
          : (existing.sizeId ?? existing.sizeCopy ?? undefined);

    const qty = typeof args["qty"] === "number" ? args["qty"] : existing.qty;

    const modifiers = Array.isArray(args["modifiers"])
      ? (args["modifiers"] as unknown[]).map((m) => ({
          optionQuery: typeof m === "string" ? m : String(m),
        }))
      : isSwappingItem
        ? []
        : existing.modifiers.map((m) => ({
            groupId: m.modifierGroupId,
            optionQuery: m.modifierOptionId,
          }));

    const note =
      args["note"] !== undefined
        ? typeof args["note"] === "string"
          ? args["note"]
          : null
        : existing.note;

    const outcome = this.deps.engine.buildValidatedCartItem(
      {
        itemQuery,
        sizeQuery,
        qty,
        confirmedLargeQty: Boolean(args["confirmed_large_qty"]),
        modifiers,
        useDefaultsForRequired: Boolean(args["use_defaults"]),
        note,
      },
      this.deps.menu,
      existing.lineId
    );

    if (!outcome.ok || !outcome.item) {
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: outcome.code,
          message: outcome.message,
          alternatives: outcome.alternatives,
          availableSizes: outcome.availableSizes,
          missingGroup: outcome.missingGroup,
        },
      };
    }

    const previous = this.cart.items[idx]!;
    this.cart.items[idx] = outcome.item;

    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );
    if (!limitCheck.ok) {
      this.cart.items[idx] = previous;
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: "ORDER_LIMIT_EXCEEDED",
          message: limitCheck.message,
          requiresTransfer: true,
        },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    this.invalidateReadback();
    return {
      toolCallId,
      name: "change_item",
      ok: true,
      data: {
        message: `Updated to ${outcome.item.qty}x ${outcome.item.sizeCopy ? `${outcome.item.sizeCopy} ` : ""}${outcome.item.nameCopy}.`,
        updatedLine: outcome.item,
        quote: limitCheck.quote,
        spokenSubtotal: formatPriceSpoken(limitCheck.quote.subtotalCents),
      },
    };
  }

  private handleRemoveItem(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const idx = this.findCartLineIndex(
      typeof args["line_id"] === "string" ? args["line_id"] : undefined,
      typeof args["match_item"] === "string" ? args["match_item"] : undefined
    );

    if (idx < 0) {
      return {
        toolCallId,
        name: "remove_item",
        ok: false,
        data: {
          code: "LINE_NOT_FOUND",
          message: "I didn't see that item in your cart.",
        },
      };
    }

    const existing = this.cart.items[idx]!;
    const qtyToRemove =
      typeof args["qty_to_remove"] === "number" ? args["qty_to_remove"] : existing.qty;

    if (qtyToRemove >= existing.qty) {
      this.cart.items.splice(idx, 1);
    } else {
      existing.qty -= qtyToRemove;
    }

    this.invalidateReadback();
    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );

    return {
      toolCallId,
      name: "remove_item",
      ok: true,
      data: {
        message: `Removed ${existing.nameCopy} from your cart.`,
        quote,
        spokenSubtotal: formatPriceSpoken(quote.subtotalCents),
      },
    };
  }

  private handleGetCart(toolCallId: string): ToolExecutionResult {
    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    return {
      toolCallId,
      name: "get_cart",
      ok: true,
      data: {
        items: this.cart.items,
        customerFirstName: this.cart.customerFirstName,
        pickupAt: this.cart.pickupAt,
        isScheduled: this.cart.isScheduled,
        spokenPickupTime: this.spokenPickupTime,
        quote,
        spokenSubtotal: formatPriceSpoken(quote.subtotalCents),
        spokenTax: formatPriceSpoken(quote.taxCents),
        spokenTotal: formatPriceSpoken(quote.totalCents),
      },
    };
  }

  private handleSetName(toolCallId: string, firstName: string): ToolExecutionResult {
    const cleaned = firstName.trim().slice(0, 60);
    if (!cleaned) {
      return {
        toolCallId,
        name: "set_name",
        ok: false,
        data: { error: "Please provide the caller's first name." },
      };
    }
    this.cart.customerFirstName = cleaned;
    this.invalidateReadback();
    return {
      toolCallId,
      name: "set_name",
      ok: true,
      data: { customerFirstName: cleaned },
    };
  }

  private handleSetPickupTime(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const nowUtc = new Date(this.nowMs());
    const mode = typeof args["mode"] === "string" ? args["mode"] : undefined;
    const localTime = typeof args["local_time"] === "string" ? args["local_time"] : undefined;
    const localDate = typeof args["local_date"] === "string" ? args["local_date"] : undefined;
    const pickupAtUtc =
      typeof args["pickup_at_utc"] === "string" ? args["pickup_at_utc"] : undefined;

    const isScheduledRequest =
      mode === "scheduled" || Boolean(localTime || localDate || pickupAtUtc);

    const res = isScheduledRequest
      ? validateScheduledPickupTime(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          this.deps.restaurant.prepMinutes,
          { pickupAtUtc, localDate, localTime },
          nowUtc
        )
      : computeImmediatePickupTime(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          this.deps.restaurant.prepMinutes,
          nowUtc
        );

    if (!res.valid || !res.pickupAtUtc) {
      return {
        toolCallId,
        name: "set_pickup_time",
        ok: false,
        data: {
          error: res.error,
          isScheduled: true,
          nextOpeningSpoken: res.nextOpeningSpoken,
        },
      };
    }

    this.cart.pickupAt = res.pickupAtUtc;
    this.cart.isScheduled = res.isScheduled;
    this.spokenPickupTime = res.spokenPickupTime ?? null;
    this.invalidateReadback();

    return {
      toolCallId,
      name: "set_pickup_time",
      ok: true,
      data: {
        pickupAtUtc: res.pickupAtUtc,
        isScheduled: res.isScheduled,
        spokenPickupTime: res.spokenPickupTime,
      },
    };
  }

  private handleReadBack(toolCallId: string): ToolExecutionResult {
    if (this.cart.items.length === 0) {
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { error: "The cart is empty. Add at least one item before reading back." },
      };
    }

    // If pickup time isn't set yet, auto-resolve immediate pickup if open, or require scheduled time if closed (D7)
    if (!this.cart.pickupAt) {
      const nowUtc = new Date(this.nowMs());
      const hours = checkOpeningHours(
        this.deps.restaurant.hours,
        this.deps.restaurant.holidayHours,
        this.deps.restaurant.timezone,
        nowUtc
      );
      if (hours.acceptsImmediatePickup) {
        const imm = computeImmediatePickupTime(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          this.deps.restaurant.prepMinutes,
          nowUtc
        );
        if (imm.valid && imm.pickupAtUtc) {
          this.cart.pickupAt = imm.pickupAtUtc;
          this.cart.isScheduled = false;
          this.spokenPickupTime = imm.spokenPickupTime ?? null;
        }
      } else {
        const next = getNextOpeningWindows(
          this.deps.restaurant.hours,
          this.deps.restaurant.holidayHours,
          this.deps.restaurant.timezone,
          nowUtc,
          7
        );
        return {
          toolCallId,
          name: "read_back",
          ok: false,
          data: {
            code: "SCHEDULED_TIME_REQUIRED",
            error: `The restaurant is currently closed (today's hours: ${hours.spokenTodayHours}). Please choose a scheduled pickup time during ${next[0]?.spoken ?? "our next opening hours"}.`,
          },
        };
      }
    }

    if (!this.cart.customerFirstName) {
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: {
          code: "NAME_REQUIRED",
          error: "Please get the caller's first name before the final read-back.",
        },
      };
    }

    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );
    if (!limitCheck.ok) {
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { code: "ORDER_LIMIT_EXCEEDED", error: limitCheck.message },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    const rb = buildReadbackScript(
      this.cart,
      limitCheck.quote,
      this.deps.restaurant,
      this.spokenPickupTime
    );
    this.lastReadbackFingerprint = rb.cartFingerprint;

    return {
      toolCallId,
      name: "read_back",
      ok: true,
      data: {
        script: rb.script,
        quote: rb.quote,
      },
      mandatorySpokenText: rb.script,
    };
  }

  private async handleConfirmOrder(
    toolCallId: string,
    callerConfirmed: boolean
  ): Promise<ToolExecutionResult> {
    // Idempotency: if already confirmed for this call, return existing order without duplicating (Section 10)
    if (this.confirmedOrder) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: true,
        data: {
          alreadyConfirmed: true,
          order: this.confirmedOrder,
          message: `Order #${this.confirmedOrder.orderNumber} is already confirmed.`,
        },
      };
    }

    if (!callerConfirmed) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "CONFIRMATION_REQUIRED",
          error: "The caller must explicitly confirm the read-back before placing the order.",
        },
      };
    }

    if (this.cart.items.length === 0 || !this.cart.customerFirstName) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "INCOMPLETE_ORDER",
          error: "Items and customer first name are required before confirming.",
        },
      };
    }

    // Must have read back the exact current cart state (Section 9). Check before pickupAt
    // because read_back auto-resolves immediate ASAP pickup when the restaurant is open.
    const currentFp = computeCartFingerprint(this.cart);
    if (this.lastReadbackFingerprint !== currentFp) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "READBACK_REQUIRED",
          error: "The cart changed or has not been read back yet. Call read_back and get caller confirmation first.",
        },
      };
    }

    if (!this.cart.pickupAt) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "INCOMPLETE_ORDER",
          error: "A valid pickup time is required before confirming.",
        },
      };
    }

    // Re-check 86 availability and order limits right before confirming (Section 11.2)
    for (const line of this.cart.items) {
      const check = this.deps.engine.validate(
        {
          itemId: line.itemRef,
          sizeId: line.sizeId,
          qty: line.qty,
          selectedModifiers: line.modifiers.map((m) => ({
            groupId: m.modifierGroupId,
            optionId: m.modifierOptionId,
          })),
          note: line.note,
        },
        this.deps.menu
      );
      if (!check.valid) {
        return {
          toolCallId,
          name: "confirm_order",
          ok: false,
          data: { code: "ITEM_NO_LONGER_VALID", errors: check.errors },
        };
      }
    }

    const limitCheck = this.deps.engine.checkOrderLimits(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps,
      this.deps.restaurant.maxOrderCents
    );
    if (!limitCheck.ok) {
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: { code: "ORDER_LIMIT_EXCEEDED", error: limitCheck.message },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const utcDate = nowIso.slice(0, 10);
    const orderNumber = await this.deps.store.getNextDailyOrderNumber(
      this.deps.restaurant.id,
      utcDate
    );
    const idempotencyKey = `${this.deps.callId}:${this.confirmedOrderSequence}`;

    const candidate: ConfirmedOrder = {
      id: crypto.randomUUID(),
      restaurantId: this.deps.restaurant.id,
      callId: this.deps.callId,
      orderNumber,
      status: "confirmed",
      idempotencyKey,
      customerFirstName: this.cart.customerFirstName,
      callbackHash: this.deps.callbackHash,
      pickupAt: this.cart.pickupAt,
      isScheduled: this.cart.isScheduled,
      subtotalCents: limitCheck.quote.subtotalCents,
      taxCents: limitCheck.quote.taxCents,
      totalCents: limitCheck.quote.totalCents,
      payment: "pay_at_pickup",
      menuSnapshotId: this.deps.menuSnapshotId,
      readbackConfirmedAt: nowIso,
      externalRef: null,
      items: structuredClone(this.cart.items),
      createdAt: nowIso,
    };

    const { order: saved, created } = await this.deps.store.saveOrderIdempotent(candidate);
    if (created || saved.status !== "submitted") {
      const submission = await this.deps.orderSink.submit(saved);
      saved.status = "submitted";
      saved.externalRef = submission.externalRef;
    }

    this.confirmedOrder = saved;

    const pickupPhrase = this.spokenPickupTime
      ? saved.isScheduled
        ? `scheduled for ${this.spokenPickupTime}`
        : `ready in ${this.spokenPickupTime}`
      : "ready at your pickup time";

    return {
      toolCallId,
      name: "confirm_order",
      ok: true,
      data: {
        order: saved,
        externalRef: saved.externalRef,
        message: `You're all set, ${saved.customerFirstName}! Order number ${saved.orderNumber} is confirmed, ${pickupPhrase}, and you'll pay at pickup.`,
      },
      mandatorySpokenText: `You're all set, ${saved.customerFirstName}. Your order number is ${saved.orderNumber}, ${pickupPhrase}, and you'll pay ${formatPriceSpoken(saved.totalCents)} at pickup. Is there anything else I can help you with?`,
    };
  }

  /**
   * Saves an unconfirmed non-empty cart as a `draft` order on dropped/abandoned calls
   * so reviewers can inspect it, WITHOUT submitting it to the order sink (Section 10).
   */
  async saveDraftIfUnconfirmed(): Promise<ConfirmedOrder | null> {
    if (this.confirmedOrder || this.cart.items.length === 0) return null;

    const quote = this.deps.engine.quote(
      this.cart,
      this.deps.menu,
      this.deps.restaurant.taxRateBps
    );
    const nowIso = new Date(this.nowMs()).toISOString();
    const utcDate = nowIso.slice(0, 10);
    const orderNumber = await this.deps.store.getNextDailyOrderNumber(
      this.deps.restaurant.id,
      utcDate
    );

    const draft: ConfirmedOrder = {
      id: crypto.randomUUID(),
      restaurantId: this.deps.restaurant.id,
      callId: this.deps.callId,
      orderNumber,
      status: "draft",
      idempotencyKey: `${this.deps.callId}:draft`,
      customerFirstName: this.cart.customerFirstName ?? "",
      callbackHash: this.deps.callbackHash,
      pickupAt: this.cart.pickupAt ?? "",
      isScheduled: this.cart.isScheduled,
      subtotalCents: quote.subtotalCents,
      taxCents: quote.taxCents,
      totalCents: quote.totalCents,
      payment: "pay_at_pickup",
      menuSnapshotId: this.deps.menuSnapshotId,
      readbackConfirmedAt: "",
      externalRef: null,
      items: structuredClone(this.cart.items),
      createdAt: nowIso,
    };

    const { order } = await this.deps.store.saveOrderIdempotent(draft);
    return order;
  }
}
