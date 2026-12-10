import type { LlmToolCall, LlmToolDefinition } from "../adapters/llm.js";
import type { OrderSinkAdapter } from "../adapters/order-sink.js";
import {
  isPlaceholderToolString,
  normalizeToolArguments,
} from "../adapters/workers-ai-llm.js";
import {
  checkOpeningHours,
  computeImmediatePickupTime,
  formatTimeSpoken,
  getNextOpeningWindows,
  validateScheduledPickupTime,
} from "../menu/hours.js";
import { searchMenu } from "../menu/menu-search.js";
import { formatPriceSpoken } from "../menu/spoken-format.js";
import type { CallStore } from "../storage/call-store.js";
import type { Cart, CartItem, ConfirmedOrder, Restaurant } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";
import {
  DeterministicOrderEngine,
  isKitchenNotePhrase,
  mergeKitchenNotes,
} from "./order-engine.js";
import { buildReadbackScript, computeCartFingerprint } from "./readback.js";

const INVALID_NAME_PLACEHOLDERS = new Set([
  "",
  "none",
  "null",
  "undefined",
  "unknown",
  "n/a",
  "na",
  "nil",
  "anonymous",
  "guest",
  "caller",
  "customer",
  "no name",
  "nothing",
  "tbd",
  "pending",
  "missing",
]);

const META_NAME_REGEX =
  /\b(caller|customer|first\s*name|last\s*name|unknown|not\s+(yet\s+)?(known|provided|given|specified)|at\s+this\s+point|which\s+is|so\s+we|placeholder|ask\s+for|need\s+to|unnamed|missing|unavailable)\b|[,;:()[\]{}?!]/i;

/**
 * Validates that a customer first name looks like a real human name and NOT a placeholder,
 * sentence, or leaked LLM reasoning string (e.g. "caller's first name, which is unknown...").
 */
export function isValidCustomerFirstName(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 30) return false;
  if (INVALID_NAME_PLACEHOLDERS.has(trimmed.toLowerCase())) return false;
  if (META_NAME_REGEX.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return false;
  if (!/[a-zA-Z]/.test(trimmed)) return false;
  return true;
}

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || isPlaceholderToolString(trimmed)) return undefined;
  return trimmed;
}

const EXPLICIT_CANCEL_OR_HANGUP_REGEX =
  /\b(cancel(\s+(the|my|this))?\s*(order|everything|it)?|never\s*mind|forget\s+(it|the\s+order)|don'?t\s+want(\s+to\s+order)?|no\s+longer\s+want|hang\s+up|end\s+the\s+call|goodbye|bye\s+now|have\s+to\s+go|gotta\s+go)\b/i;

/**
 * True only when the caller explicitly asks to cancel their unconfirmed order or hang up.
 * Phrases like "Nothing.", "That's all.", or "No thanks." return false because they mean
 * the caller is done adding items and ready to confirm checkout.
 */
export function isExplicitCancelOrHangup(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return EXPLICIT_CANCEL_OR_HANGUP_REGEX.test(cleaned);
}

export interface PendingItemSelection {
  itemId: string;
  itemName: string;
  missingReason: string;
  missingGroupName?: string;
  missingOptions?: string[];
  modifiersSoFar: string[];
  qty: number;
  note: string | null;
}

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
    description:
      "Validate and add an item (with size, modifiers, quantity, and note) to the cart. If a required choice is missing, ask the caller and call add_item again with the same item and their chosen modifiers.",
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
          description: "Modifier option names or IDs (cook temperature, side, dressing, extras, etc.).",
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
      "Politely end the call ONLY after the order is confirmed (or cart is empty) and the caller says goodbye, or if the caller explicitly asks to cancel/hang up. Never call end_call while an unconfirmed draft order has items.",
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
  private pendingItemSelection: PendingItemSelection | null = null;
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

  getPendingItemSelection(): PendingItemSelection | null {
    return this.pendingItemSelection;
  }

  private formatNextOpenPrompt(nowUtc: Date): string {
    const next = getNextOpeningWindows(
      this.deps.restaurant.hours,
      this.deps.restaurant.holidayHours,
      this.deps.restaurant.timezone,
      nowUtc,
      7
    );
    const first = next[0];
    if (!first) {
      return "We're closed right now. What time during our open hours would you like to pick up?";
    }
    const openTime = formatTimeSpoken(first.open);
    const openPhrase = first.dayLabel === "today" ? `at ${openTime}` : `${first.dayLabel} at ${openTime}`;
    return `We're closed right now, and we open ${openPhrase}. What time would you like to pick up?`;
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

  /**
   * Returns the exact single missing checkout detail and focused spoken question so the
   * assistant never loops on a generic "Would you like to confirm?" when name/pickup/read-back is missing.
   */
  getMissingCheckoutDetailPrompt(nowMs?: number): { code: string; message: string } {
    const state = this.getCheckoutState(nowMs);
    switch (state) {
      case "empty":
        return {
          code: "EMPTY_CART",
          message: "I don't have any items on your order yet. What can I get started for you?",
        };
      case "needs_name":
        return {
          code: "NAME_REQUIRED",
          message: "What name should I put the order under?",
        };
      case "needs_pickup_time":
        return {
          code: "SCHEDULED_TIME_REQUIRED",
          message: this.formatNextOpenPrompt(new Date(nowMs ?? this.nowMs())),
        };
      case "needs_readback":
        return {
          code: "READBACK_REQUIRED",
          message: "Let me read your order back first so we can make sure everything sounds right.",
        };
      case "awaiting_confirmation":
        return {
          code: "CONFIRMATION_REQUIRED",
          message: "Does everything I read back sound right to go ahead and place the order?",
        };
      case "confirmed":
        return {
          code: "ALREADY_CONFIRMED",
          message: `Order number ${this.confirmedOrder?.orderNumber ?? ""} is already confirmed.`,
        };
    }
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
    if ((raw === undefined || raw === null) && this.isAwaitingReadbackConfirmation()) {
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
    context?: { turnId?: string | number; callerText?: string }
  ): Promise<ToolExecutionResult> {
    if (context?.turnId !== undefined) {
      this.beginCallerTurn(context.turnId);
    }

    // Always normalize stringified primitives ("null", "false", "1") into real types or null.
    const args = normalizeToolArguments(call.arguments ?? {});

    // Per-turn duplicate guard for every tool (add_item has its own canonical-item &
    // idempotency_key guard; confirm_order has its own DB-backed idempotency guard;
    // end_call depends on live cart/confirmation state).
    const useGeneralTurnCache =
      call.name !== "add_item" && call.name !== "confirm_order" && call.name !== "end_call";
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
        result = this.handleSearchMenu(call.id, typeof args["query"] === "string" ? args["query"] : "");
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
        result = this.handleSetName(
          call.id,
          typeof args["first_name"] === "string" ? args["first_name"] : ""
        );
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
          data: {
            transferring: true,
            reason: typeof args["reason"] === "string" ? args["reason"] : "requested",
          },
          controlAction: {
            type: "transfer",
            reason: typeof args["reason"] === "string" ? args["reason"] : "requested",
          },
        };
        break;
      case "end_call":
        result = this.handleEndCall(call.id, args, context?.callerText);
        break;
      default:
        return {
          toolCallId: call.id,
          name: call.name,
          ok: false,
          data: {
            error: `Unknown tool "${call.name}".`,
            message: "Sorry, could you say that again?",
          },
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
        message: `I already have the ${existingLine?.nameCopy ?? "item"} on your order.`,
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
      ? (args["modifiers"] as unknown[])
          .map((m) =>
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
          .filter((m) => m.optionQuery.trim().length > 0)
      : [];

    const itemQuery = cleanOptionalString(args["item"]) ?? "";
    const sizeQuery = cleanOptionalString(args["size"]);
    const qty = typeof args["qty"] === "number" ? args["qty"] : 1;
    const note = cleanOptionalString(args["note"]);

    // Never silently fill missing required choices with menu defaults; always ask the caller.
    const outcome = this.deps.engine.buildValidatedCartItem(
      {
        itemQuery,
        sizeQuery,
        qty,
        confirmedLargeQty: args["confirmed_large_qty"] === true,
        modifiers: rawMods,
        useDefaultsForRequired: false,
        note,
      },
      this.deps.menu
    );

    if (!outcome.ok || !outcome.item) {
      if (
        outcome.resolvedItem &&
        (outcome.code === "MISSING_REQUIRED_MODIFIER" || outcome.code === "SIZE_REQUIRED")
      ) {
        this.pendingItemSelection = {
          itemId: outcome.resolvedItem.id,
          itemName: outcome.resolvedItem.name,
          missingReason: outcome.message,
          missingGroupName: outcome.missingGroup?.name,
          missingOptions:
            outcome.missingGroup?.options.map((o) => o.name) ??
            outcome.availableSizes?.map((s) => s.name),
          modifiersSoFar: rawMods.map((m) => m.optionQuery),
          qty,
          note: note ?? null,
        };
      }
      return {
        toolCallId,
        name: "add_item",
        ok: false,
        data: {
          code: outcome.code,
          message: outcome.message,
          error: outcome.message,
          resolvedItem: outcome.resolvedItem,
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
          error: limitCheck.message,
          requiresTransfer: true,
        },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    this.turnAddedSignatures.set(signature, outcome.item.lineId);
    if (idempotencyKey) {
      this.seenAddIdempotencyKeys.set(idempotencyKey, outcome.item.lineId);
    }

    this.pendingItemSelection = null;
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
    const lineIdArg = cleanOptionalString(args["line_id"]);
    const matchItemArg = cleanOptionalString(args["match_item"]);
    let idx = this.findCartLineIndex(lineIdArg, matchItemArg);
    if (idx < 0 && !lineIdArg && !matchItemArg && this.cart.items.length === 1) {
      idx = 0;
    }

    if (idx < 0) {
      const msg = "I didn't see that item on your order yet. Which item did you want to change?";
      return {
        toolCallId,
        name: "change_item",
        ok: false,
        data: {
          code: "LINE_NOT_FOUND",
          message: msg,
          error: msg,
        },
      };
    }

    const existing = this.cart.items[idx]!;
    const newItemArg = cleanOptionalString(args["new_item"]);
    const isSwappingItem = Boolean(newItemArg);
    const itemQuery = newItemArg ?? existing.itemRef;

    const sizeArg = cleanOptionalString(args["size"]);
    const sizeQuery =
      sizeArg !== undefined
        ? sizeArg
        : isSwappingItem
          ? undefined
          : (existing.sizeId ?? existing.sizeCopy ?? undefined);

    const qty = typeof args["qty"] === "number" ? args["qty"] : existing.qty;

    const rawExplicitModifiers = Array.isArray(args["modifiers"])
      ? (args["modifiers"] as unknown[])
          .map((m) => (typeof m === "string" ? m : String(m ?? "")).trim())
          .filter((m) => m.length > 0 && !isPlaceholderToolString(m))
      : [];

    // Check if the model put kitchen/prep note requests (e.g. ["Extra Sauce"], ["no onions"]) into
    // `modifiers` when none of them match a real modifier option on this item. Preserve existing
    // required modifiers and save those phrases onto the item note instead (Fix 2).
    const existingMenuItem = !isSwappingItem
      ? this.deps.menu.items.find((i) => i.id === existing.itemRef)
      : undefined;
    const allowedOptionNamesLower = new Set<string>();
    if (existingMenuItem) {
      const groupsById = new Map(this.deps.menu.modifierGroups.map((g) => [g.id, g]));
      for (const gid of existingMenuItem.modifierGroupIds) {
        const g = groupsById.get(gid);
        if (!g) continue;
        for (const o of g.options) {
          allowedOptionNamesLower.add(o.name.trim().toLowerCase());
          allowedOptionNamesLower.add(o.id.trim().toLowerCase());
        }
      }
    }

    const notePhrasesFromModifiers: string[] = [];
    const realModifierQueries: string[] = [];
    for (const m of rawExplicitModifiers) {
      const normM = m.toLowerCase();
      if (
        !isSwappingItem &&
        existingMenuItem?.allowNotes &&
        !allowedOptionNamesLower.has(normM) &&
        isKitchenNotePhrase(m)
      ) {
        notePhrasesFromModifiers.push(m.toLowerCase());
      } else {
        realModifierQueries.push(m);
      }
    }

    const hasExplicitModifiers = realModifierQueries.length > 0;
    const modifiers = hasExplicitModifiers
      ? realModifierQueries.map((optionQuery) => ({ optionQuery }))
      : isSwappingItem
        ? []
        : existing.modifiers.map((m) => ({
            groupId: m.modifierGroupId,
            optionQuery: m.modifierOptionId,
          }));

    const cleanedNote = cleanOptionalString(args["note"]);
    const note =
      notePhrasesFromModifiers.length > 0
        ? mergeKitchenNotes(cleanedNote ?? existing.note, notePhrasesFromModifiers)
        : cleanedNote !== undefined
          ? cleanedNote
          : existing.note;

    const outcome = this.deps.engine.buildValidatedCartItem(
      {
        itemQuery,
        sizeQuery,
        qty,
        confirmedLargeQty: args["confirmed_large_qty"] === true,
        modifiers,
        useDefaultsForRequired: false,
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
          error: outcome.message,
          resolvedItem: outcome.resolvedItem,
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
          error: limitCheck.message,
          requiresTransfer: true,
        },
        controlAction: { type: "transfer", reason: "order_limit_exceeded" },
      };
    }

    this.invalidateReadback();
    const noteOnlyUpdate =
      !isSwappingItem &&
      sizeArg === undefined &&
      !hasExplicitModifiers &&
      qty === previous.qty &&
      (cleanedNote !== undefined || notePhrasesFromModifiers.length > 0);
    const addedNoteText =
      notePhrasesFromModifiers.length > 0
        ? notePhrasesFromModifiers.join(", ")
        : (cleanedNote ?? outcome.item.note ?? "");
    const message = noteOnlyUpdate
      ? `Sure, I'll note ${addedNoteText} on the ${outcome.item.nameCopy}.`
      : `Updated to ${outcome.item.qty === 1 ? "a" : outcome.item.qty} ${outcome.item.sizeCopy ? `${outcome.item.sizeCopy} ` : ""}${outcome.item.nameCopy}.`;

    return {
      toolCallId,
      name: "change_item",
      ok: true,
      data: {
        message,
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
      cleanOptionalString(args["line_id"]),
      cleanOptionalString(args["match_item"])
    );

    if (idx < 0) {
      const msg = "I didn't see that item on your order.";
      return {
        toolCallId,
        name: "remove_item",
        ok: false,
        data: {
          code: "LINE_NOT_FOUND",
          message: msg,
          error: msg,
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

  private handleEndCall(
    toolCallId: string,
    args: Record<string, unknown>,
    callerText?: string
  ): ToolExecutionResult {
    const reason = cleanOptionalString(args["reason"]) ?? "completed";
    const callerExplicitlyCancelledOrHungUp = isExplicitCancelOrHangup(callerText ?? "");

    // Never allow end_call while an unconfirmed draft order with items exists,
    // unless the caller clearly asked to cancel or hang up. Ask ONLY for what is missing.
    if (this.cart.items.length > 0 && !this.confirmedOrder && !callerExplicitlyCancelledOrHungUp) {
      const missing = this.getMissingCheckoutDetailPrompt(this.nowMs());
      const msg =
        missing.code === "NAME_REQUIRED"
          ? "Your order isn't confirmed yet — what name should I put it under?"
          : missing.code === "SCHEDULED_TIME_REQUIRED"
            ? `Your order isn't confirmed yet. ${missing.message}`
            : missing.code === "READBACK_REQUIRED"
              ? "Your order isn't confirmed yet — let me read it back so we can confirm it."
              : missing.message;

      return {
        toolCallId,
        name: "end_call",
        ok: false,
        data: {
          code: "ORDER_NOT_CONFIRMED",
          missingCode: missing.code,
          message: msg,
          error: msg,
        },
      };
    }

    return {
      toolCallId,
      name: "end_call",
      ok: true,
      data: { ending: true, reason },
      controlAction: { type: "end_call", reason },
    };
  }

  private handleSetName(toolCallId: string, firstName: string): ToolExecutionResult {
    const cleaned = firstName.trim();
    if (!isValidCustomerFirstName(cleaned)) {
      const msg = "What name should I put the order under?";
      return {
        toolCallId,
        name: "set_name",
        ok: false,
        data: { code: "NAME_REQUIRED", message: msg, error: msg },
      };
    }
    this.cart.customerFirstName = cleaned;
    this.invalidateReadback();
    return {
      toolCallId,
      name: "set_name",
      ok: true,
      data: {
        customerFirstName: cleaned,
        message: `Got it, I have the order under ${cleaned}.`,
      },
    };
  }

  private handleSetPickupTime(
    toolCallId: string,
    args: Record<string, unknown>
  ): ToolExecutionResult {
    const nowUtc = new Date(this.nowMs());
    const mode = cleanOptionalString(args["mode"]);
    const localTime = cleanOptionalString(args["local_time"]);
    const localDate = cleanOptionalString(args["local_date"]);
    const pickupAtUtc = cleanOptionalString(args["pickup_at_utc"]);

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
      const msg = res.error ?? this.formatNextOpenPrompt(nowUtc);
      return {
        toolCallId,
        name: "set_pickup_time",
        ok: false,
        data: {
          code: "INVALID_PICKUP_TIME",
          message: msg,
          error: msg,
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
        message: res.spokenPickupTime
          ? `Great, I have pickup set for ${res.spokenPickupTime}.`
          : "Great, I have your pickup time set.",
      },
    };
  }

  private handleReadBack(toolCallId: string): ToolExecutionResult {
    if (this.cart.items.length === 0) {
      const msg = "I don't have anything on your order yet. What can I get started for you?";
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: { code: "EMPTY_CART", message: msg, error: msg },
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
        const msg = this.formatNextOpenPrompt(nowUtc);
        return {
          toolCallId,
          name: "read_back",
          ok: false,
          data: {
            code: "SCHEDULED_TIME_REQUIRED",
            message: msg,
            error: msg,
          },
        };
      }
    }

    if (!isValidCustomerFirstName(this.cart.customerFirstName)) {
      this.cart.customerFirstName = null;
      const msg = "What name should I put the order under?";
      return {
        toolCallId,
        name: "read_back",
        ok: false,
        data: {
          code: "NAME_REQUIRED",
          message: msg,
          error: msg,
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
        data: { code: "ORDER_LIMIT_EXCEEDED", message: limitCheck.message, error: limitCheck.message },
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
          message: "You're all set! Anything else I can help with?",
        },
      };
    }

    if (!callerConfirmed) {
      const msg = "Just want to make sure — would you like me to go ahead and place that order?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "CONFIRMATION_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    if (this.cart.items.length === 0) {
      const msg = "I don't have any items on your order yet. What can I get started for you?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "INCOMPLETE_ORDER",
          message: msg,
          error: msg,
        },
      };
    }

    if (!this.cart.customerFirstName) {
      const msg = "What name should I put the order under?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "NAME_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    if (!this.cart.pickupAt) {
      const nowUtc = new Date(this.nowMs());
      const hours = checkOpeningHours(
        this.deps.restaurant.hours,
        this.deps.restaurant.holidayHours,
        this.deps.restaurant.timezone,
        nowUtc
      );
      if (!hours.acceptsImmediatePickup) {
        const msg = this.formatNextOpenPrompt(nowUtc);
        return {
          toolCallId,
          name: "confirm_order",
          ok: false,
          data: {
            code: "SCHEDULED_TIME_REQUIRED",
            message: msg,
            error: msg,
          },
        };
      }
    }

    // Must have read back the exact current cart state (Section 9). Check before pickupAt
    // when open because read_back auto-resolves immediate ASAP pickup.
    const currentFp = computeCartFingerprint(this.cart);
    if (this.lastReadbackFingerprint !== currentFp) {
      const msg = "Let me read your order back first so we can make sure everything sounds right.";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "READBACK_REQUIRED",
          message: msg,
          error: msg,
        },
      };
    }

    if (!this.cart.pickupAt) {
      const msg = "What time would you like to pick that up?";
      return {
        toolCallId,
        name: "confirm_order",
        ok: false,
        data: {
          code: "INCOMPLETE_ORDER",
          message: msg,
          error: msg,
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
