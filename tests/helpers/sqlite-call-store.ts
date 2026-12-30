import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { localDayUtcRange } from "../../src/menu/hours.js";
import { DRAFT_ORDER_NUMBER_BASE } from "../../src/storage/call-store.js";
import type {
  BenchmarkUsageDelta,
  CallFinalizationUpdate,
  CallStore,
  RestaurantLookupResult,
  TranscriptCallDetail,
  TranscriptCallListPage,
  UpsertCallTurnReviewInput,
} from "../../src/storage/call-store.js";
import type {
  CallOutcome,
  CallRecord,
  CallTurnRecord,
  CallTurnReviewRecord,
  CartItem,
  CartItemModifier,
  ConfirmedOrder,
  PhoneNumberMapping,
  Restaurant,
  WeeklyHours,
} from "../../src/types/domain.js";

/**
 * Test implementation of `CallStore` backed by real SQLite (`node:sqlite`)
 * running the actual `migrations/*.sql` schema files in order.
 */
export class SqliteCallStore implements CallStore {
  private readonly greetingCache = new Map<string, Uint8Array>();

  constructor(public readonly db: DatabaseSync) {}

  static async create(): Promise<SqliteCallStore> {
    const db = new DatabaseSync(":memory:");
    const migrationsDir = resolve(process.cwd(), "migrations");
    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const sql = await readFile(resolve(migrationsDir, file), "utf8");
      db.exec(sql);
    }
    db.exec("PRAGMA foreign_keys = ON;");
    return new SqliteCallStore(db);
  }

  seedRestaurant(restaurant: Restaurant, phoneNumber: PhoneNumberMapping): void {
    this.db
      .prepare(
        `INSERT INTO restaurant (
           id, name, status, timezone, tax_rate_bps, prep_minutes, hours,
           holiday_hours, transfer_e164, max_order_cents, tapaway_tenant_id,
           tapaway_location_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        restaurant.id,
        restaurant.name,
        restaurant.status,
        restaurant.timezone,
        restaurant.taxRateBps,
        restaurant.prepMinutes,
        JSON.stringify(restaurant.hours),
        restaurant.holidayHours ? JSON.stringify(restaurant.holidayHours) : null,
        restaurant.transferE164,
        restaurant.maxOrderCents,
        restaurant.tapawayTenantId,
        restaurant.tapawayLocationId,
        restaurant.createdAt
      );

    this.db
      .prepare(
        `INSERT INTO phone_number (
           id, restaurant_id, e164, provider, provider_sid, mode,
           published_e164, active_from, active_to, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        phoneNumber.id,
        phoneNumber.restaurantId,
        phoneNumber.e164,
        phoneNumber.provider,
        phoneNumber.providerSid,
        phoneNumber.mode,
        phoneNumber.publishedE164,
        phoneNumber.activeFrom,
        phoneNumber.activeTo,
        restaurant.createdAt
      );
  }

  seedMenuSnapshot(
    snapshotId: string,
    restaurantId: string,
    version: number,
    checksum: string,
    itemCount: number,
    publishedAt: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO menu_snapshot (
           id, restaurant_id, version, schema, source, checksum, r2_key,
           item_count, validated_by, published_at, is_active, created_at
         ) VALUES (?, ?, ?, 'menu.v1', 'manual', ?, ?, ?, 'test', ?, 1, ?)`
      )
      .run(
        snapshotId,
        restaurantId,
        version,
        checksum,
        `${restaurantId}/menus/v${version}.json`,
        itemCount,
        publishedAt,
        publishedAt
      );
  }

  async lookupRestaurantByNumber(e164: string): Promise<RestaurantLookupResult | null> {
    const row = this.db
      .prepare(
        `SELECT
           r.*,
           p.id AS pn_id, p.e164 AS pn_e164, p.provider AS pn_provider,
           p.provider_sid AS pn_provider_sid, p.mode AS pn_mode,
           p.published_e164 AS pn_published_e164, p.active_from AS pn_active_from,
           p.active_to AS pn_active_to, p.routing_mode AS pn_routing_mode,
           p.picker_group_id AS pn_picker_group_id
         FROM phone_number p
         INNER JOIN restaurant r ON r.id = p.restaurant_id
         WHERE p.e164 = ? AND p.active_to IS NULL
         LIMIT 1`
      )
      .get(e164) as Record<string, unknown> | undefined;

    if (!row) return null;
    if (row["pn_routing_mode"] === "picker") return null;

    return {
      restaurant: {
        id: String(row["id"]),
        name: String(row["name"]),
        status: row["status"] as Restaurant["status"],
        timezone: String(row["timezone"]),
        taxRateBps: Number(row["tax_rate_bps"]),
        prepMinutes: Number(row["prep_minutes"]),
        hours: JSON.parse(String(row["hours"])) as WeeklyHours,
        holidayHours: row["holiday_hours"]
          ? (JSON.parse(String(row["holiday_hours"])) as Restaurant["holidayHours"])
          : null,
        transferE164: (row["transfer_e164"] as string | null) ?? null,
        maxOrderCents: Number(row["max_order_cents"]),
        tapawayTenantId: (row["tapaway_tenant_id"] as string | null) ?? null,
        tapawayLocationId: (row["tapaway_location_id"] as string | null) ?? null,
        createdAt: String(row["created_at"]),
      },
      phoneNumber: {
        id: String(row["pn_id"]),
        restaurantId: String(row["id"]),
        e164: String(row["pn_e164"]),
        provider: row["pn_provider"] as PhoneNumberMapping["provider"],
        providerSid: (row["pn_provider_sid"] as string | null) ?? null,
        mode: row["pn_mode"] as PhoneNumberMapping["mode"],
        publishedE164: (row["pn_published_e164"] as string | null) ?? null,
        activeFrom: String(row["pn_active_from"]),
        activeTo: (row["pn_active_to"] as string | null) ?? null,
        routingMode: "direct",
        pickerGroupId: (row["pn_picker_group_id"] as string | null) ?? null,
      },
    };
  }

  async getRestaurantById(restaurantId: string): Promise<Restaurant | null> {
    const row = this.db
      .prepare(`SELECT * FROM restaurant WHERE id = ? LIMIT 1`)
      .get(restaurantId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row["id"]),
      name: String(row["name"]),
      status: row["status"] as Restaurant["status"],
      timezone: String(row["timezone"]),
      taxRateBps: Number(row["tax_rate_bps"]),
      prepMinutes: Number(row["prep_minutes"]),
      hours: JSON.parse(String(row["hours"])) as WeeklyHours,
      holidayHours: row["holiday_hours"]
        ? (JSON.parse(String(row["holiday_hours"])) as Restaurant["holidayHours"])
        : null,
      transferE164: (row["transfer_e164"] as string | null) ?? null,
      maxOrderCents: Number(row["max_order_cents"]),
      tapawayTenantId: (row["tapaway_tenant_id"] as string | null) ?? null,
      tapawayLocationId: (row["tapaway_location_id"] as string | null) ?? null,
      createdAt: String(row["created_at"]),
    };
  }

  async getDailyNeurons(restaurantId: string, utcDate: string): Promise<number> {
    const row = this.db
      .prepare(`SELECT neurons FROM usage_daily WHERE restaurant_id = ? AND date = ?`)
      .get(restaurantId, utcDate) as { neurons: number } | undefined;
    return row?.neurons ?? 0;
  }

  async getCallByProviderId(providerCallId: string): Promise<CallRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM call WHERE provider_call_id = ? LIMIT 1`)
      .get(providerCallId) as Record<string, unknown> | undefined;
    if (!row) return null;

    return {
      id: String(row["id"]),
      restaurantId: String(row["restaurant_id"]),
      phoneNumberId: String(row["phone_number_id"]),
      provider: row["provider"] as CallRecord["provider"],
      providerCallId: String(row["provider_call_id"]),
      fromHash: String(row["from_hash"]),
      fromMasked: String(row["from_masked"]),
      forwardedFromMasked: (row["forwarded_from_masked"] as string | null) ?? null,
      startedAt: String(row["started_at"]),
      answeredAt: (row["answered_at"] as string | null) ?? null,
      endedAt: (row["ended_at"] as string | null) ?? null,
      durationS: (row["duration_s"] as number | null) ?? null,
      outcome: (row["outcome"] as CallOutcome | null) ?? null,
      transferReason: (row["transfer_reason"] as string | null) ?? null,
      menuSnapshotId: (row["menu_snapshot_id"] as string | null) ?? null,
      sttModel: String(row["stt_model"]),
      llmModel: String(row["llm_model"]),
      ttsModel: String(row["tts_model"]),
      voice: String(row["voice"]),
      configVersion: String(row["config_version"]),
      latencyP50Ms: (row["latency_p50_ms"] as number | null) ?? null,
      latencyP95Ms: (row["latency_p95_ms"] as number | null) ?? null,
      bargeIns: Number(row["barge_ins"] ?? 0),
      falseBargeIns: Number(row["false_barge_ins"] ?? 0),
      neuronsUsed: Number(row["neurons_used"] ?? 0),
      estCostMicrousd: Number(row["est_cost_microusd"] ?? 0),
      recordingR2Key: (row["recording_r2_key"] as string | null) ?? null,
      retentionUntil: (row["retention_until"] as string | null) ?? null,
      evalConsent: Number(row["eval_consent"] ?? 0) === 1,
      createdAt: String(row["created_at"]),
    };
  }

  async upsertCallStart(record: CallRecord): Promise<{ call: CallRecord; created: boolean }> {
    const existing = await this.getCallByProviderId(record.providerCallId);
    if (existing) return { call: existing, created: false };

    this.db
      .prepare(
        `INSERT INTO call (
           id, restaurant_id, phone_number_id, provider, provider_call_id,
           from_hash, from_masked, forwarded_from_masked, started_at, answered_at,
           menu_snapshot_id, stt_model, llm_model, tts_model, voice, config_version,
           retention_until, eval_consent, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.restaurantId,
        record.phoneNumberId,
        record.provider,
        record.providerCallId,
        record.fromHash,
        record.fromMasked,
        record.forwardedFromMasked,
        record.startedAt,
        record.answeredAt,
        record.menuSnapshotId,
        record.sttModel,
        record.llmModel,
        record.ttsModel,
        record.voice,
        record.configVersion,
        record.retentionUntil,
        record.evalConsent ? 1 : 0,
        record.createdAt
      );
    return { call: record, created: true };
  }

  async recordCallTurn(turn: CallTurnRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO call_turn (
           id, call_id, restaurant_id, seq, speaker, text_redacted,
           started_ms, ended_ms, eot_confidence, eager_used, interrupted,
           heard_until_ms, response_latency_ms, tool_calls, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        turn.id,
        turn.callId,
        turn.restaurantId,
        turn.seq,
        turn.speaker,
        turn.textRedacted,
        turn.startedMs,
        turn.endedMs,
        turn.eotConfidence,
        turn.eagerUsed ? 1 : 0,
        turn.interrupted ? 1 : 0,
        turn.heardUntilMs,
        turn.responseLatencyMs,
        turn.toolCalls ? JSON.stringify(turn.toolCalls) : null,
        turn.createdAt
      );
  }

  async markCallTurnInterrupted(
    turnId: string,
    restaurantId: string,
    heardUntilMs: number
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE call_turn
         SET interrupted = 1, heard_until_ms = ?
         WHERE id = ? AND restaurant_id = ?`
      )
      .run(Math.max(0, Math.round(heardUntilMs)), turnId, restaurantId);
  }

  async finalizeCall(
    callId: string,
    restaurantId: string,
    utcDate: string,
    update: CallFinalizationUpdate
  ): Promise<void> {
    const m = update.metrics;
    const callMinutes = Number((update.durationS / 60).toFixed(4));
    const estCostCents = Math.round(m.estCostMicrousd / 10_000);

    const updated = this.db
      .prepare(
        `UPDATE call
         SET ended_at = ?, duration_s = ?, outcome = ?, transfer_reason = ?,
             menu_snapshot_id = COALESCE(?, menu_snapshot_id),
             recording_r2_key = COALESCE(?, recording_r2_key),
             latency_p50_ms = ?, latency_p95_ms = ?,
             barge_ins = ?, false_barge_ins = ?,
             neurons_used = ?, est_cost_microusd = ?, retention_until = ?
         WHERE id = ? AND restaurant_id = ? AND ended_at IS NULL`
      )
      .run(
        update.endedAt,
        update.durationS,
        update.outcome,
        update.transferReason,
        update.menuSnapshotId,
        update.recordingR2Key ?? null,
        m.latencyP50Ms,
        m.latencyP95Ms,
        m.bargeIns,
        m.falseBargeIns,
        m.totalNeurons,
        m.estCostMicrousd,
        update.retentionUntil,
        callId,
        restaurantId
      );

    if (Number(updated.changes ?? 0) === 0) {
      return;
    }

    this.db
      .prepare(
        `INSERT INTO usage_daily (
           id, restaurant_id, date, calls, minutes, stt_minutes, tts_chars,
           llm_in_tokens, llm_out_tokens, neurons, twilio_minutes, est_cost_cents, updated_at
         ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(restaurant_id, date) DO UPDATE SET
           calls = calls + 1,
           minutes = minutes + excluded.minutes,
           stt_minutes = stt_minutes + excluded.stt_minutes,
           tts_chars = tts_chars + excluded.tts_chars,
           llm_in_tokens = llm_in_tokens + excluded.llm_in_tokens,
           llm_out_tokens = llm_out_tokens + excluded.llm_out_tokens,
           neurons = neurons + excluded.neurons,
           twilio_minutes = twilio_minutes + excluded.twilio_minutes,
           est_cost_cents = est_cost_cents + excluded.est_cost_cents,
           updated_at = excluded.updated_at`
      )
      .run(
        crypto.randomUUID(),
        restaurantId,
        utcDate,
        callMinutes,
        m.sttMinutes,
        m.ttsChars,
        m.llmInputTokens,
        m.llmOutputTokens,
        m.totalNeurons,
        callMinutes,
        estCostCents,
        update.endedAt
      );
  }

  private recordingEnabled = false;
  public readonly savedRecordings = new Map<string, Uint8Array>();

  setRecordingEnabled(enabled: boolean): void {
    this.recordingEnabled = enabled;
  }

  isRecordingEnabled(): boolean {
    return this.recordingEnabled;
  }

  async saveCallRecording(r2Key: string, audioBytes: Uint8Array): Promise<string | null> {
    if (!this.recordingEnabled) return null;
    this.savedRecordings.set(r2Key, new Uint8Array(audioBytes));
    return r2Key;
  }

  async recordBenchmarkUsage(
    restaurantId: string,
    utcDate: string,
    delta: BenchmarkUsageDelta
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO usage_daily (
           id, restaurant_id, date, calls, minutes, stt_minutes, tts_chars,
           llm_in_tokens, llm_out_tokens, neurons, twilio_minutes, est_cost_cents, updated_at
         ) VALUES (?, ?, ?, 0, 0, 0, 0, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(restaurant_id, date) DO UPDATE SET
           llm_in_tokens = llm_in_tokens + excluded.llm_in_tokens,
           llm_out_tokens = llm_out_tokens + excluded.llm_out_tokens,
           neurons = neurons + excluded.neurons,
           est_cost_cents = est_cost_cents + excluded.est_cost_cents,
           updated_at = excluded.updated_at`
      )
      .run(
        crypto.randomUUID(),
        restaurantId,
        utcDate,
        delta.inputTokens,
        delta.outputTokens,
        delta.neurons,
        Math.round((delta.neurons * 11) / 10_000),
        delta.updatedAt
      );
  }

  async getCachedGreetingAudio(cacheKey: string): Promise<Uint8Array | null> {
    if (!this.recordingEnabled) return null;
    return this.greetingCache.get(cacheKey) ?? null;
  }

  async putCachedGreetingAudio(cacheKey: string, mulawAudio: Uint8Array): Promise<void> {
    if (!this.recordingEnabled) return;
    this.greetingCache.set(cacheKey, mulawAudio);
  }

  async getNextDailyOrderNumber(
    restaurantId: string,
    businessDate: string,
    purpose: "confirmed" | "draft" = "confirmed"
  ): Promise<number> {
    const restaurant = this.db
      .prepare(`SELECT timezone FROM restaurant WHERE id = ? LIMIT 1`)
      .get(restaurantId) as { timezone: string } | undefined;
    const timeZone = restaurant?.timezone ?? "UTC";
    const { startIso, endIso } = localDayUtcRange(businessDate, timeZone);
    const floor = purpose === "draft" ? DRAFT_ORDER_NUMBER_BASE - 1 : 0;
    const existing = this.db
      .prepare(
        purpose === "draft"
          ? `SELECT COALESCE(MAX(order_number), ?) AS max_num
             FROM "order"
             WHERE restaurant_id = ? AND created_at >= ? AND created_at < ?
               AND order_number >= ?`
          : `SELECT COALESCE(MAX(order_number), ?) AS max_num
             FROM "order"
             WHERE restaurant_id = ? AND created_at >= ? AND created_at < ?
               AND status != 'draft' AND order_number < ?`
      )
      .get(
        ...(purpose === "draft"
          ? [floor, restaurantId, startIso, endIso, DRAFT_ORDER_NUMBER_BASE]
          : [floor, restaurantId, startIso, endIso, DRAFT_ORDER_NUMBER_BASE])
      ) as { max_num: number } | undefined;
    const seed = (existing?.max_num ?? floor) + 1;
    const allocated = this.db
      .prepare(
        `INSERT INTO daily_order_counter (
           restaurant_id, business_date, purpose, last_order_number
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(restaurant_id, business_date, purpose) DO UPDATE SET
           last_order_number = MAX(last_order_number + 1, excluded.last_order_number)
         RETURNING last_order_number`
      )
      .get(restaurantId, businessDate, purpose, seed) as { last_order_number: number } | undefined;
    return allocated?.last_order_number ?? seed;
  }

  async saveOrderIdempotent(
    order: ConfirmedOrder
  ): Promise<{ order: ConfirmedOrder; created: boolean }> {
    const existing = this.db
      .prepare(`SELECT id FROM "order" WHERE idempotency_key = ? AND restaurant_id = ? LIMIT 1`)
      .get(order.idempotencyKey, order.restaurantId) as { id: string } | undefined;

    if (existing) {
      const full = await this.getOrderById(existing.id, order.restaurantId);
      if (full) return { order: full, created: false };
    }

    this.db
      .prepare(
        `INSERT INTO "order" (
           id, restaurant_id, call_id, order_number, status, idempotency_key,
           customer_first_name, callback_hash, pickup_at, is_scheduled,
           subtotal_cents, tax_cents, total_cents, payment, menu_snapshot_id,
           readback_confirmed_at, external_ref, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        order.id,
        order.restaurantId,
        order.callId,
        order.orderNumber,
        order.status,
        order.idempotencyKey,
        order.customerFirstName,
        order.callbackHash,
        order.pickupAt,
        order.isScheduled ? 1 : 0,
        order.subtotalCents,
        order.taxCents,
        order.totalCents,
        order.payment,
        order.menuSnapshotId,
        order.readbackConfirmedAt || null,
        order.externalRef,
        order.createdAt
      );

    for (const item of order.items) {
      const orderItemId = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO order_item (
             id, order_id, restaurant_id, item_ref, name_copy, size_copy,
             qty, unit_price_cents, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          orderItemId,
          order.id,
          order.restaurantId,
          item.itemRef,
          item.nameCopy,
          item.sizeCopy,
          item.qty,
          item.unitPriceCents,
          item.note,
          order.createdAt
        );

      for (const mod of item.modifiers) {
        this.db
          .prepare(
            `INSERT INTO order_item_modifier (
               id, order_item_id, order_id, restaurant_id, modifier_ref,
               name_copy, price_cents, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            crypto.randomUUID(),
            orderItemId,
            order.id,
            order.restaurantId,
            mod.modifierOptionId,
            mod.nameCopy,
            mod.priceCents,
            order.createdAt
          );
      }
    }

    return { order, created: true };
  }

  async updateSubmittedOrder(order: ConfirmedOrder): Promise<ConfirmedOrder> {
    const existing = await this.getOrderById(order.id, order.restaurantId);
    if (!existing) {
      throw new Error(`Cannot update missing order ${order.id}`);
    }
    if (existing.status !== "submitted" && existing.status !== "confirmed") {
      throw new Error(`Order ${order.id} is ${existing.status} and cannot be edited`);
    }

    this.db
      .prepare(
        `UPDATE "order"
         SET customer_first_name = ?, pickup_at = ?, is_scheduled = ?,
             subtotal_cents = ?, tax_cents = ?, total_cents = ?
         WHERE id = ? AND restaurant_id = ?`
      )
      .run(
        order.customerFirstName,
        order.pickupAt,
        order.isScheduled ? 1 : 0,
        order.subtotalCents,
        order.taxCents,
        order.totalCents,
        order.id,
        order.restaurantId
      );
    this.db
      .prepare(`DELETE FROM order_item_modifier WHERE order_id = ? AND restaurant_id = ?`)
      .run(order.id, order.restaurantId);
    this.db
      .prepare(`DELETE FROM order_item WHERE order_id = ? AND restaurant_id = ?`)
      .run(order.id, order.restaurantId);

    const createdAt = order.createdAt || existing.createdAt;
    for (const item of order.items) {
      const orderItemId = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO order_item (
             id, order_id, restaurant_id, item_ref, name_copy, size_copy,
             qty, unit_price_cents, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          orderItemId,
          order.id,
          order.restaurantId,
          item.itemRef,
          item.nameCopy,
          item.sizeCopy,
          item.qty,
          item.unitPriceCents,
          item.note,
          createdAt
        );
      for (const mod of item.modifiers) {
        this.db
          .prepare(
            `INSERT INTO order_item_modifier (
               id, order_item_id, order_id, restaurant_id, modifier_ref,
               name_copy, price_cents, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            crypto.randomUUID(),
            orderItemId,
            order.id,
            order.restaurantId,
            mod.modifierOptionId,
            mod.nameCopy,
            mod.priceCents,
            createdAt
          );
      }
    }

    const saved = await this.getOrderById(order.id, order.restaurantId);
    if (!saved) throw new Error(`Updated order ${order.id} could not be reloaded`);
    return saved;
  }

  async markOrderSubmitted(
    orderId: string,
    restaurantId: string,
    externalRef: string,
    submittedAt: string
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE "order" SET status = 'submitted', external_ref = ?
         WHERE id = ? AND restaurant_id = ?`
      )
      .run(externalRef, orderId, restaurantId);

    this.db
      .prepare(
        `INSERT INTO audit_log (id, restaurant_id, who, what, detail, occurred_at)
         VALUES (?, ?, 'order_sink', 'order.submitted', ?, ?)`
      )
      .run(
        crypto.randomUUID(),
        restaurantId,
        JSON.stringify({ orderId, externalRef }),
        submittedAt
      );
  }

  private hydrateOrder(row: Record<string, unknown>): ConfirmedOrder {
    const orderId = String(row["id"]);
    const restaurantId = String(row["restaurant_id"]);

    const itemRows = this.db
      .prepare(
        `SELECT * FROM order_item WHERE order_id = ? AND restaurant_id = ? ORDER BY rowid ASC`
      )
      .all(orderId, restaurantId) as Array<Record<string, unknown>>;

    const modRows = this.db
      .prepare(
        `SELECT * FROM order_item_modifier WHERE order_id = ? AND restaurant_id = ? ORDER BY rowid ASC`
      )
      .all(orderId, restaurantId) as Array<Record<string, unknown>>;

    const modsByItemId = new Map<string, CartItemModifier[]>();
    for (const m of modRows) {
      const oiId = String(m["order_item_id"]);
      const list = modsByItemId.get(oiId) ?? [];
      list.push({
        modifierGroupId: "",
        modifierOptionId: String(m["modifier_ref"]),
        nameCopy: String(m["name_copy"]),
        priceCents: Number(m["price_cents"]),
      });
      modsByItemId.set(oiId, list);
    }

    const items: CartItem[] = itemRows.map((it) => ({
      lineId: String(it["id"]),
      itemRef: String(it["item_ref"]),
      nameCopy: String(it["name_copy"]),
      sizeId: null,
      sizeCopy: (it["size_copy"] as string | null) ?? null,
      qty: Number(it["qty"]),
      unitPriceCents: Number(it["unit_price_cents"]),
      modifiers: modsByItemId.get(String(it["id"])) ?? [],
      note: (it["note"] as string | null) ?? null,
    }));

    return {
      id: orderId,
      restaurantId,
      callId: String(row["call_id"]),
      orderNumber: Number(row["order_number"]),
      status: row["status"] as ConfirmedOrder["status"],
      idempotencyKey: String(row["idempotency_key"]),
      customerFirstName: String(row["customer_first_name"] ?? ""),
      callbackHash: (row["callback_hash"] as string | null) ?? null,
      pickupAt: String(row["pickup_at"] ?? ""),
      isScheduled: Number(row["is_scheduled"]) === 1,
      subtotalCents: Number(row["subtotal_cents"]),
      taxCents: Number(row["tax_cents"]),
      totalCents: Number(row["total_cents"]),
      payment: "pay_at_pickup",
      menuSnapshotId: String(row["menu_snapshot_id"]),
      readbackConfirmedAt: String(row["readback_confirmed_at"] ?? ""),
      externalRef: (row["external_ref"] as string | null) ?? null,
      items,
      createdAt: String(row["created_at"]),
    };
  }

  async getOrderById(orderId: string, restaurantId: string): Promise<ConfirmedOrder | null> {
    const row = this.db
      .prepare(`SELECT * FROM "order" WHERE id = ? AND restaurant_id = ? LIMIT 1`)
      .get(orderId, restaurantId) as Record<string, unknown> | undefined;
    return row ? this.hydrateOrder(row) : null;
  }

  async listOrders(
    restaurantId: string,
    limit: number,
    offset: number
  ): Promise<ConfirmedOrder[]> {
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    const rows = this.db
      .prepare(
        `SELECT * FROM "order"
         WHERE restaurant_id = ?
         ORDER BY created_at DESC, order_number DESC
         LIMIT ? OFFSET ?`
      )
      .all(restaurantId, safeLimit, safeOffset) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateOrder(r));
  }

  async findRecentSubmittedOrdersByCallerHash(
    restaurantId: string,
    callerHash: string,
    sinceIso: string,
    limit = 5
  ): Promise<ConfirmedOrder[]> {
    if (!callerHash.trim()) return [];
    const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT o.* FROM "order" o
         LEFT JOIN call c ON c.id = o.call_id AND c.restaurant_id = o.restaurant_id
         WHERE o.restaurant_id = ?
           AND o.status IN ('submitted', 'confirmed')
           AND o.created_at >= ?
           AND (o.callback_hash = ? OR c.from_hash = ?)
         ORDER BY o.created_at DESC, o.order_number DESC
         LIMIT ?`
      )
      .all(restaurantId, sinceIso, callerHash, callerHash, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateOrder(r));
  }

  private mapCallRow(row: Record<string, unknown>): CallRecord {
    return {
      id: String(row["id"]),
      restaurantId: String(row["restaurant_id"]),
      phoneNumberId: String(row["phone_number_id"]),
      provider: row["provider"] as CallRecord["provider"],
      providerCallId: String(row["provider_call_id"]),
      fromHash: String(row["from_hash"]),
      fromMasked: String(row["from_masked"]),
      forwardedFromMasked: (row["forwarded_from_masked"] as string | null) ?? null,
      startedAt: String(row["started_at"]),
      answeredAt: (row["answered_at"] as string | null) ?? null,
      endedAt: (row["ended_at"] as string | null) ?? null,
      durationS: (row["duration_s"] as number | null) ?? null,
      outcome: (row["outcome"] as CallOutcome | null) ?? null,
      transferReason: (row["transfer_reason"] as string | null) ?? null,
      menuSnapshotId: (row["menu_snapshot_id"] as string | null) ?? null,
      sttModel: String(row["stt_model"]),
      llmModel: String(row["llm_model"]),
      ttsModel: String(row["tts_model"]),
      voice: String(row["voice"]),
      configVersion: String(row["config_version"]),
      latencyP50Ms: (row["latency_p50_ms"] as number | null) ?? null,
      latencyP95Ms: (row["latency_p95_ms"] as number | null) ?? null,
      bargeIns: Number(row["barge_ins"] ?? 0),
      falseBargeIns: Number(row["false_barge_ins"] ?? 0),
      neuronsUsed: Number(row["neurons_used"] ?? 0),
      estCostMicrousd: Number(row["est_cost_microusd"] ?? 0),
      recordingR2Key: (row["recording_r2_key"] as string | null) ?? null,
      retentionUntil: (row["retention_until"] as string | null) ?? null,
      evalConsent: Number(row["eval_consent"] ?? 0) === 1,
      createdAt: String(row["created_at"]),
    };
  }

  private mapCallTurnRow(row: Record<string, unknown>): CallTurnRecord {
    let toolCalls: unknown[] | null = null;
    const rawTools = row["tool_calls"];
    if (typeof rawTools === "string" && rawTools.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(rawTools);
        toolCalls = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        toolCalls = null;
      }
    }
    return {
      id: String(row["id"]),
      callId: String(row["call_id"]),
      restaurantId: String(row["restaurant_id"]),
      seq: Number(row["seq"]),
      speaker: row["speaker"] as CallTurnRecord["speaker"],
      textRedacted: String(row["text_redacted"] ?? ""),
      startedMs: Number(row["started_ms"] ?? 0),
      endedMs: (row["ended_ms"] as number | null) ?? null,
      eotConfidence: (row["eot_confidence"] as number | null) ?? null,
      eagerUsed: Number(row["eager_used"] ?? 0) === 1,
      interrupted: Number(row["interrupted"] ?? 0) === 1,
      heardUntilMs: (row["heard_until_ms"] as number | null) ?? null,
      responseLatencyMs: (row["response_latency_ms"] as number | null) ?? null,
      toolCalls,
      createdAt: String(row["created_at"]),
    };
  }

  private mapCallTurnReviewRow(row: Record<string, unknown>): CallTurnReviewRecord {
    return {
      callId: String(row["call_id"]),
      turnId: String(row["turn_id"]),
      restaurantId: String(row["restaurant_id"]),
      actedDifferently: (row["acted_differently"] as string | null) ?? null,
      placeToImprove: (row["place_to_improve"] as string | null) ?? null,
      updatedAt: String(row["updated_at"]),
    };
  }

  async listCallsForTranscriptLog(limit: number, offset: number): Promise<TranscriptCallListPage> {
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM call`)
      .get() as { total: number } | undefined;
    const total = Number(countRow?.total ?? 0);

    const callRows = this.db
      .prepare(
        `SELECT * FROM call
         ORDER BY started_at DESC, created_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(safeLimit, safeOffset) as Array<Record<string, unknown>>;

    const calls = callRows.map((r) => this.mapCallRow(r));
    const turnsByCallId: Record<string, CallTurnRecord[]> = {};
    const reviewsByCallId: Record<string, CallTurnReviewRecord[]> = {};

    if (calls.length === 0) {
      return { calls, total, turnsByCallId, reviewsByCallId };
    }

    const callIds = calls.map((c) => c.id);
    const placeholders = callIds.map(() => "?").join(", ");

    const turnRows = this.db
      .prepare(
        `SELECT * FROM call_turn
         WHERE call_id IN (${placeholders})
         ORDER BY call_id ASC, seq ASC`
      )
      .all(...callIds) as Array<Record<string, unknown>>;

    for (const row of turnRows) {
      const turn = this.mapCallTurnRow(row);
      const list = turnsByCallId[turn.callId] ?? [];
      list.push(turn);
      turnsByCallId[turn.callId] = list;
    }

    const reviewRows = this.db
      .prepare(
        `SELECT * FROM call_turn_review
         WHERE call_id IN (${placeholders})`
      )
      .all(...callIds) as Array<Record<string, unknown>>;

    for (const row of reviewRows) {
      const review = this.mapCallTurnReviewRow(row);
      const list = reviewsByCallId[review.callId] ?? [];
      list.push(review);
      reviewsByCallId[review.callId] = list;
    }

    return { calls, total, turnsByCallId, reviewsByCallId };
  }

  async getCallTranscriptDetail(callId: string): Promise<TranscriptCallDetail | null> {
    const callRow = this.db
      .prepare(`SELECT * FROM call WHERE id = ? LIMIT 1`)
      .get(callId) as Record<string, unknown> | undefined;
    if (!callRow) return null;

    const turnRows = this.db
      .prepare(
        `SELECT * FROM call_turn
         WHERE call_id = ?
         ORDER BY seq ASC`
      )
      .all(callId) as Array<Record<string, unknown>>;

    const reviewRows = this.db
      .prepare(
        `SELECT * FROM call_turn_review
         WHERE call_id = ?`
      )
      .all(callId) as Array<Record<string, unknown>>;

    return {
      call: this.mapCallRow(callRow),
      turns: turnRows.map((r) => this.mapCallTurnRow(r)),
      reviews: reviewRows.map((r) => this.mapCallTurnReviewRow(r)),
    };
  }

  async upsertCallTurnReview(
    input: UpsertCallTurnReviewInput
  ): Promise<CallTurnReviewRecord | null> {
    const turnRow = this.db
      .prepare(
        `SELECT id, call_id, restaurant_id
         FROM call_turn
         WHERE id = ? AND call_id = ?
         LIMIT 1`
      )
      .get(input.turnId, input.callId) as
      | { id: string; call_id: string; restaurant_id: string }
      | undefined;
    if (!turnRow) return null;

    const existing = this.db
      .prepare(
        `SELECT acted_differently, place_to_improve
         FROM call_turn_review
         WHERE call_id = ? AND turn_id = ?
         LIMIT 1`
      )
      .get(input.callId, input.turnId) as
      | { acted_differently: string | null; place_to_improve: string | null }
      | undefined;

    const actedDifferently =
      input.actedDifferently !== undefined
        ? input.actedDifferently
        : (existing?.acted_differently ?? null);
    const placeToImprove =
      input.placeToImprove !== undefined
        ? input.placeToImprove
        : (existing?.place_to_improve ?? null);

    this.db
      .prepare(
        `INSERT INTO call_turn_review (
           call_id, turn_id, restaurant_id, acted_differently, place_to_improve, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id, turn_id) DO UPDATE SET
           acted_differently = excluded.acted_differently,
           place_to_improve = excluded.place_to_improve,
           updated_at = excluded.updated_at`
      )
      .run(
        turnRow.call_id,
        turnRow.id,
        turnRow.restaurant_id,
        actedDifferently,
        placeToImprove,
        input.updatedAt
      );

    return {
      callId: turnRow.call_id,
      turnId: turnRow.id,
      restaurantId: turnRow.restaurant_id,
      actedDifferently,
      placeToImprove,
      updatedAt: input.updatedAt,
    };
  }

  close(): void {
    this.db.close();
  }
}
