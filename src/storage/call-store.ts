import type { InboundRoute } from "../adapters/catalog-source.js";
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
} from "../types/domain.js";
import { base64ToBytes, bytesToBase64 } from "../audio/mulaw.js";
import { localDayUtcRange } from "../menu/hours.js";
import type { CallMetricsSummary } from "../telemetry/metrics.js";

/** Kitchen ticket numbers stay below this. Drafts use this band and are never spoken. */
export const DRAFT_ORDER_NUMBER_BASE = 1_000_000;

export interface RestaurantLookupResult {
  restaurant: Restaurant;
  phoneNumber: PhoneNumberMapping;
}

export interface CallFinalizationUpdate {
  endedAt: string;
  durationS: number;
  outcome: CallOutcome;
  transferReason: string | null;
  menuSnapshotId: string | null;
  recordingR2Key?: string | null;
  retentionUntil: string;
  metrics: CallMetricsSummary;
}

export interface BenchmarkUsageDelta {
  inputTokens: number;
  outputTokens: number;
  neurons: number;
  updatedAt: string;
}

export interface TranscriptCallListPage {
  calls: CallRecord[];
  total: number;
  turnsByCallId: Record<string, CallTurnRecord[]>;
  reviewsByCallId: Record<string, CallTurnReviewRecord[]>;
}

export interface TranscriptCallDetail {
  call: CallRecord;
  turns: CallTurnRecord[];
  reviews: CallTurnReviewRecord[];
}

export interface UpsertCallTurnReviewInput {
  callId: string;
  turnId: string;
  actedDifferently?: string | null;
  placeToImprove?: string | null;
  updatedAt: string;
}

/**
 * Storage contract used by the Edge Worker and CallSession Durable Object.
 * Every query is strictly scoped to `restaurant_id` (R9, Section 6.3, 13).
 */
export interface CallStore {
  lookupRestaurantByNumber(e164: string): Promise<RestaurantLookupResult | null>;
  lookupInboundRoute?(e164: string): Promise<InboundRoute | null>;
  getRestaurantById(restaurantId: string): Promise<Restaurant | null>;
  getDailyNeurons(restaurantId: string, utcDate: string): Promise<number>;
  recordBenchmarkUsage(
    restaurantId: string,
    utcDate: string,
    delta: BenchmarkUsageDelta
  ): Promise<void>;
  getCallByProviderId(providerCallId: string): Promise<CallRecord | null>;
  upsertCallStart(record: CallRecord): Promise<{ call: CallRecord; created: boolean }>;
  recordCallTurn(turn: CallTurnRecord): Promise<void>;
  markCallTurnInterrupted?(
    turnId: string,
    restaurantId: string,
    heardUntilMs: number
  ): Promise<void>;
  finalizeCall(
    callId: string,
    restaurantId: string,
    utcDate: string,
    update: CallFinalizationUpdate
  ): Promise<void>;
  isRecordingEnabled(): boolean;
  saveCallRecording(r2Key: string, audioBytes: Uint8Array): Promise<string | null>;
  getCachedGreetingAudio(cacheKey: string): Promise<Uint8Array | null>;
  putCachedGreetingAudio(cacheKey: string, mulawAudio: Uint8Array): Promise<void>;

  // Phase 2: Multi-tenant order persistence & reviewer tickets (Section 13, PA-008)
  getNextDailyOrderNumber(
    restaurantId: string,
    businessDate: string,
    purpose?: "confirmed" | "draft"
  ): Promise<number>;
  saveOrderIdempotent(order: ConfirmedOrder): Promise<{ order: ConfirmedOrder; created: boolean }>;
  /**
   * Rewrites a submitted/confirmed order after a same-call post-confirmation edit.
   * Keeps id, order number, idempotency key, status, and external_ref.
   */
  updateSubmittedOrder(order: ConfirmedOrder): Promise<ConfirmedOrder>;
  markOrderSubmitted(
    orderId: string,
    restaurantId: string,
    externalRef: string,
    submittedAt: string
  ): Promise<void>;
  getOrderById(orderId: string, restaurantId: string): Promise<ConfirmedOrder | null>;
  listOrders(restaurantId: string, limit: number, offset: number): Promise<ConfirmedOrder[]>;
  /**
   * Recent submitted/confirmed orders for this restaurant and hashed caller number.
   * Looks at `order.callback_hash` and, for older rows, `call.from_hash`.
   */
  findRecentSubmittedOrdersByCallerHash(
    restaurantId: string,
    callerHash: string,
    sinceIso: string,
    limit?: number
  ): Promise<ConfirmedOrder[]>;

  // Transcript review log (/phoneAwayTranscriptLog): read-only over call/call_turn, writes only call_turn_review
  listCallsForTranscriptLog(limit: number, offset: number): Promise<TranscriptCallListPage>;
  getCallTranscriptDetail(callId: string): Promise<TranscriptCallDetail | null>;
  upsertCallTurnReview(input: UpsertCallTurnReviewInput): Promise<CallTurnReviewRecord | null>;
}

interface RestaurantRow {
  id: string;
  name: string;
  status: Restaurant["status"];
  timezone: string;
  tax_rate_bps: number;
  prep_minutes: number;
  hours: string;
  holiday_hours: string | null;
  transfer_e164: string | null;
  max_order_cents: number;
  tapaway_tenant_id: string | null;
  tapaway_location_id: string | null;
  created_at: string;
}

function mapRestaurantRow(row: RestaurantRow): Restaurant {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    timezone: row.timezone,
    taxRateBps: row.tax_rate_bps,
    prepMinutes: row.prep_minutes,
    hours: JSON.parse(row.hours) as WeeklyHours,
    holidayHours: row.holiday_hours
      ? (JSON.parse(row.holiday_hours) as Restaurant["holidayHours"])
      : null,
    transferE164: row.transfer_e164,
    maxOrderCents: row.max_order_cents,
    tapawayTenantId: row.tapaway_tenant_id,
    tapawayLocationId: row.tapaway_location_id,
    createdAt: row.created_at,
  };
}

function parseToolCalls(raw: unknown): unknown[] | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
}

function mapCallRow(row: Record<string, unknown>): CallRecord {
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

function mapCallTurnRow(row: Record<string, unknown>): CallTurnRecord {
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
    toolCalls: parseToolCalls(row["tool_calls"]),
    createdAt: String(row["created_at"]),
  };
}

function mapCallTurnReviewRow(row: Record<string, unknown>): CallTurnReviewRecord {
  return {
    callId: String(row["call_id"]),
    turnId: String(row["turn_id"]),
    restaurantId: String(row["restaurant_id"]),
    actedDifferently: (row["acted_differently"] as string | null) ?? null,
    placeToImprove: (row["place_to_improve"] as string | null) ?? null,
    updatedAt: String(row["updated_at"]),
  };
}

/**
 * Production/staging Cloudflare D1 + KV + optional R2 implementation of `CallStore`.
 * When `r2` is omitted, TTS audio cache and call audio recording are skipped cleanly.
 */
export class D1KvCallStore implements CallStore {
  constructor(
    private readonly db: D1Database,
    private readonly kv: KVNamespace,
    private readonly r2?: R2Bucket
  ) {}

  async lookupRestaurantByNumber(e164: string): Promise<RestaurantLookupResult | null> {
    if (!e164) return null;

    // Fast path: KV number map cache (`num:{e164}`)
    const kvKey = `num:${e164}`;
    const cached = await this.kv.get(kvKey, "json");
    if (cached && typeof cached === "object" && "restaurant" in cached && "phoneNumber" in cached) {
      const cachedResult = cached as RestaurantLookupResult;
      if (cachedResult.phoneNumber.routingMode === "picker") return null;
      return cachedResult;
    }

    // Authoritative lookup in D1 among active rows (active_to IS NULL)
    const row = await this.db
      .prepare(
        `SELECT
           r.id, r.name, r.status, r.timezone, r.tax_rate_bps, r.prep_minutes,
           r.hours, r.holiday_hours, r.transfer_e164, r.max_order_cents,
           r.tapaway_tenant_id, r.tapaway_location_id, r.created_at,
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
      .bind(e164)
      .first<
        RestaurantRow & {
          pn_id: string;
          pn_e164: string;
          pn_provider: PhoneNumberMapping["provider"];
          pn_provider_sid: string | null;
          pn_mode: PhoneNumberMapping["mode"];
          pn_published_e164: string | null;
          pn_active_from: string;
          pn_active_to: string | null;
          pn_routing_mode: string | null;
          pn_picker_group_id: string | null;
        }
      >();

    if (!row) return null;
    if (row.pn_routing_mode === "picker") return null;

    const result: RestaurantLookupResult = {
      restaurant: mapRestaurantRow(row),
      phoneNumber: {
        id: row.pn_id,
        restaurantId: row.id,
        e164: row.pn_e164,
        provider: row.pn_provider,
        providerSid: row.pn_provider_sid,
        mode: row.pn_mode,
        publishedE164: row.pn_published_e164,
        activeFrom: row.pn_active_from,
        activeTo: row.pn_active_to,
        routingMode: "direct",
        pickerGroupId: row.pn_picker_group_id,
      },
    };

    await this.kv.put(kvKey, JSON.stringify(result), { expirationTtl: 300 });
    return result;
  }

  async getRestaurantById(restaurantId: string): Promise<Restaurant | null> {
    const row = await this.db
      .prepare(
        `SELECT id, name, status, timezone, tax_rate_bps, prep_minutes,
                hours, holiday_hours, transfer_e164, max_order_cents,
                tapaway_tenant_id, tapaway_location_id, created_at
         FROM restaurant WHERE id = ? LIMIT 1`
      )
      .bind(restaurantId)
      .first<RestaurantRow>();
    return row ? mapRestaurantRow(row) : null;
  }

  async getDailyNeurons(restaurantId: string, utcDate: string): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT neurons FROM usage_daily WHERE restaurant_id = ? AND date = ? LIMIT 1`
      )
      .bind(restaurantId, utcDate)
      .first<{ neurons: number }>();
    return row?.neurons ?? 0;
  }

  async getCallByProviderId(providerCallId: string): Promise<CallRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM call WHERE provider_call_id = ? LIMIT 1`)
      .bind(providerCallId)
      .first<Record<string, unknown>>();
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
    if (existing) {
      return { call: existing, created: false };
    }

    await this.db
      .prepare(
        `INSERT INTO call (
           id, restaurant_id, phone_number_id, provider, provider_call_id,
           from_hash, from_masked, forwarded_from_masked, started_at, answered_at,
           menu_snapshot_id, stt_model, llm_model, tts_model, voice, config_version,
           retention_until, eval_consent, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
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
      )
      .run();

    return { call: record, created: true };
  }

  async recordCallTurn(turn: CallTurnRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO call_turn (
           id, call_id, restaurant_id, seq, speaker, text_redacted,
           started_ms, ended_ms, eot_confidence, eager_used, interrupted,
           heard_until_ms, response_latency_ms, tool_calls, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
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
      )
      .run();
  }

  async markCallTurnInterrupted(
    turnId: string,
    restaurantId: string,
    heardUntilMs: number
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE call_turn
         SET interrupted = 1, heard_until_ms = ?
         WHERE id = ? AND restaurant_id = ?`
      )
      .bind(Math.max(0, Math.round(heardUntilMs)), turnId, restaurantId)
      .run();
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

    const updated = await this.db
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
      .bind(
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
      )
      .run();

    if ((updated.meta?.changes ?? 0) === 0) {
      return;
    }

    await this.db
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
      .bind(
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
      )
      .run();
  }

  async recordBenchmarkUsage(
    restaurantId: string,
    utcDate: string,
    delta: BenchmarkUsageDelta
  ): Promise<void> {
    await this.db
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
      .bind(
        crypto.randomUUID(),
        restaurantId,
        utcDate,
        delta.inputTokens,
        delta.outputTokens,
        delta.neurons,
        Math.round((delta.neurons * 11) / 10_000),
        delta.updatedAt
      )
      .run();
  }

  isRecordingEnabled(): boolean {
    return Boolean(this.r2);
  }

  async saveCallRecording(r2Key: string, audioBytes: Uint8Array): Promise<string | null> {
    if (!this.r2) {
      return null;
    }
    await this.r2.put(r2Key, audioBytes, {
      httpMetadata: { contentType: "audio/wav" },
    });
    return r2Key;
  }

  async getCachedGreetingAudio(cacheKey: string): Promise<Uint8Array | null> {
    // Greeting audio lives in KV. R2 is optional and is not required for the disclosure to start quickly.
    const raw = await this.kv.get(`greeting-audio:${cacheKey}`);
    if (!raw) return null;
    try {
      return base64ToBytes(raw);
    } catch {
      return null;
    }
  }

  async putCachedGreetingAudio(cacheKey: string, mulawAudio: Uint8Array): Promise<void> {
    await this.kv.put(`greeting-audio:${cacheKey}`, bytesToBase64(mulawAudio));
  }

  async getNextDailyOrderNumber(
    restaurantId: string,
    businessDate: string,
    purpose: "confirmed" | "draft" = "confirmed"
  ): Promise<number> {
    const restaurant = await this.getRestaurantById(restaurantId);
    const timeZone = restaurant?.timezone ?? "UTC";
    const { startIso, endIso } = localDayUtcRange(businessDate, timeZone);
    const floor = purpose === "draft" ? DRAFT_ORDER_NUMBER_BASE - 1 : 0;
    const existing = await this.db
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
      .bind(
        ...(purpose === "draft"
          ? [floor, restaurantId, startIso, endIso, DRAFT_ORDER_NUMBER_BASE]
          : [floor, restaurantId, startIso, endIso, DRAFT_ORDER_NUMBER_BASE])
      )
      .first<{ max_num: number }>();
    const seed = (existing?.max_num ?? floor) + 1;

    const allocated = await this.db
      .prepare(
        `INSERT INTO daily_order_counter (
           restaurant_id, business_date, purpose, last_order_number
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(restaurant_id, business_date, purpose) DO UPDATE SET
           last_order_number = MAX(last_order_number + 1, excluded.last_order_number)
         RETURNING last_order_number`
      )
      .bind(restaurantId, businessDate, purpose, seed)
      .first<{ last_order_number: number }>();

    return allocated?.last_order_number ?? seed;
  }

  async saveOrderIdempotent(
    order: ConfirmedOrder
  ): Promise<{ order: ConfirmedOrder; created: boolean }> {
    const existing = await this.db
      .prepare(`SELECT id FROM "order" WHERE idempotency_key = ? AND restaurant_id = ? LIMIT 1`)
      .bind(order.idempotencyKey, order.restaurantId)
      .first<{ id: string }>();

    if (existing) {
      const full = await this.getOrderById(existing.id, order.restaurantId);
      if (full) return { order: full, created: false };
    }

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO "order" (
             id, restaurant_id, call_id, order_number, status, idempotency_key,
             customer_first_name, callback_hash, pickup_at, is_scheduled,
             subtotal_cents, tax_cents, total_cents, payment, menu_snapshot_id,
             readback_confirmed_at, external_ref, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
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
        ),
    ];

    for (const item of order.items) {
      const orderItemId = crypto.randomUUID();
      statements.push(
        this.db
          .prepare(
            `INSERT INTO order_item (
               id, order_id, restaurant_id, item_ref, name_copy, size_copy,
               qty, unit_price_cents, note, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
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
          )
      );

      for (const mod of item.modifiers) {
        statements.push(
          this.db
            .prepare(
              `INSERT INTO order_item_modifier (
                 id, order_item_id, order_id, restaurant_id, modifier_ref,
                 name_copy, price_cents, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              crypto.randomUUID(),
              orderItemId,
              order.id,
              order.restaurantId,
              mod.modifierOptionId,
              mod.nameCopy,
              mod.priceCents,
              order.createdAt
            )
        );
      }
    }

    await this.db.batch(statements);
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

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE "order"
           SET customer_first_name = ?, pickup_at = ?, is_scheduled = ?,
               subtotal_cents = ?, tax_cents = ?, total_cents = ?
           WHERE id = ? AND restaurant_id = ?`
        )
        .bind(
          order.customerFirstName,
          order.pickupAt,
          order.isScheduled ? 1 : 0,
          order.subtotalCents,
          order.taxCents,
          order.totalCents,
          order.id,
          order.restaurantId
        ),
      this.db
        .prepare(`DELETE FROM order_item_modifier WHERE order_id = ? AND restaurant_id = ?`)
        .bind(order.id, order.restaurantId),
      this.db
        .prepare(`DELETE FROM order_item WHERE order_id = ? AND restaurant_id = ?`)
        .bind(order.id, order.restaurantId),
    ];

    const createdAt = order.createdAt || existing.createdAt;
    for (const item of order.items) {
      const orderItemId = crypto.randomUUID();
      statements.push(
        this.db
          .prepare(
            `INSERT INTO order_item (
               id, order_id, restaurant_id, item_ref, name_copy, size_copy,
               qty, unit_price_cents, note, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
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
          )
      );
      for (const mod of item.modifiers) {
        statements.push(
          this.db
            .prepare(
              `INSERT INTO order_item_modifier (
                 id, order_item_id, order_id, restaurant_id, modifier_ref,
                 name_copy, price_cents, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              crypto.randomUUID(),
              orderItemId,
              order.id,
              order.restaurantId,
              mod.modifierOptionId,
              mod.nameCopy,
              mod.priceCents,
              createdAt
            )
        );
      }
    }

    await this.db.batch(statements);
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
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE "order"
           SET status = 'submitted', external_ref = ?
           WHERE id = ? AND restaurant_id = ?`
        )
        .bind(externalRef, orderId, restaurantId),
      this.db
        .prepare(
          `INSERT INTO audit_log (id, restaurant_id, who, what, detail, occurred_at)
           VALUES (?, ?, 'order_sink', 'order.submitted', ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          restaurantId,
          JSON.stringify({ orderId, externalRef }),
          submittedAt
        ),
    ]);
  }

  private async hydrateOrder(row: Record<string, unknown>): Promise<ConfirmedOrder> {
    const orderId = String(row["id"]);
    const restaurantId = String(row["restaurant_id"]);

    const itemRows = (
      await this.db
        .prepare(
          `SELECT * FROM order_item WHERE order_id = ? AND restaurant_id = ? ORDER BY rowid ASC`
        )
        .bind(orderId, restaurantId)
        .all<Record<string, unknown>>()
    ).results;

    const modRows = (
      await this.db
        .prepare(
          `SELECT * FROM order_item_modifier WHERE order_id = ? AND restaurant_id = ? ORDER BY rowid ASC`
        )
        .bind(orderId, restaurantId)
        .all<Record<string, unknown>>()
    ).results;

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
    const row = await this.db
      .prepare(`SELECT * FROM "order" WHERE id = ? AND restaurant_id = ? LIMIT 1`)
      .bind(orderId, restaurantId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return this.hydrateOrder(row);
  }

  async listOrders(
    restaurantId: string,
    limit: number,
    offset: number
  ): Promise<ConfirmedOrder[]> {
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    const rows = (
      await this.db
        .prepare(
          `SELECT * FROM "order"
           WHERE restaurant_id = ?
           ORDER BY created_at DESC, order_number DESC
           LIMIT ? OFFSET ?`
        )
        .bind(restaurantId, safeLimit, safeOffset)
        .all<Record<string, unknown>>()
    ).results;

    const orders: ConfirmedOrder[] = [];
    for (const r of rows) {
      orders.push(await this.hydrateOrder(r));
    }
    return orders;
  }

  async findRecentSubmittedOrdersByCallerHash(
    restaurantId: string,
    callerHash: string,
    sinceIso: string,
    limit = 5
  ): Promise<ConfirmedOrder[]> {
    if (!callerHash.trim()) return [];
    const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
    const rows = (
      await this.db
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
        .bind(restaurantId, sinceIso, callerHash, callerHash, safeLimit)
        .all<Record<string, unknown>>()
    ).results;

    const orders: ConfirmedOrder[] = [];
    for (const row of rows) {
      orders.push(await this.hydrateOrder(row));
    }
    return orders;
  }

  async listCallsForTranscriptLog(limit: number, offset: number): Promise<TranscriptCallListPage> {
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS total FROM call`)
      .first<{ total: number }>();
    const total = Number(countRow?.total ?? 0);

    const callRows = (
      await this.db
        .prepare(
          `SELECT * FROM call
           ORDER BY started_at DESC, created_at DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(safeLimit, safeOffset)
        .all<Record<string, unknown>>()
    ).results;

    const calls = callRows.map(mapCallRow);
    const turnsByCallId: Record<string, CallTurnRecord[]> = {};
    const reviewsByCallId: Record<string, CallTurnReviewRecord[]> = {};

    if (calls.length === 0) {
      return { calls, total, turnsByCallId, reviewsByCallId };
    }

    const callIds = calls.map((c) => c.id);
    const placeholders = callIds.map(() => "?").join(", ");

    const turnRows = (
      await this.db
        .prepare(
          `SELECT * FROM call_turn
           WHERE call_id IN (${placeholders})
           ORDER BY call_id ASC, seq ASC`
        )
        .bind(...callIds)
        .all<Record<string, unknown>>()
    ).results;

    for (const row of turnRows) {
      const turn = mapCallTurnRow(row);
      const list = turnsByCallId[turn.callId] ?? [];
      list.push(turn);
      turnsByCallId[turn.callId] = list;
    }

    const reviewRows = (
      await this.db
        .prepare(
          `SELECT * FROM call_turn_review
           WHERE call_id IN (${placeholders})`
        )
        .bind(...callIds)
        .all<Record<string, unknown>>()
    ).results;

    for (const row of reviewRows) {
      const review = mapCallTurnReviewRow(row);
      const list = reviewsByCallId[review.callId] ?? [];
      list.push(review);
      reviewsByCallId[review.callId] = list;
    }

    return { calls, total, turnsByCallId, reviewsByCallId };
  }

  async getCallTranscriptDetail(callId: string): Promise<TranscriptCallDetail | null> {
    const callRow = await this.db
      .prepare(`SELECT * FROM call WHERE id = ? LIMIT 1`)
      .bind(callId)
      .first<Record<string, unknown>>();
    if (!callRow) return null;

    const turnRows = (
      await this.db
        .prepare(
          `SELECT * FROM call_turn
           WHERE call_id = ?
           ORDER BY seq ASC`
        )
        .bind(callId)
        .all<Record<string, unknown>>()
    ).results;

    const reviewRows = (
      await this.db
        .prepare(
          `SELECT * FROM call_turn_review
           WHERE call_id = ?`
        )
        .bind(callId)
        .all<Record<string, unknown>>()
    ).results;

    return {
      call: mapCallRow(callRow),
      turns: turnRows.map(mapCallTurnRow),
      reviews: reviewRows.map(mapCallTurnReviewRow),
    };
  }

  async upsertCallTurnReview(
    input: UpsertCallTurnReviewInput
  ): Promise<CallTurnReviewRecord | null> {
    const turnRow = await this.db
      .prepare(
        `SELECT id, call_id, restaurant_id
         FROM call_turn
         WHERE id = ? AND call_id = ?
         LIMIT 1`
      )
      .bind(input.turnId, input.callId)
      .first<{ id: string; call_id: string; restaurant_id: string }>();
    if (!turnRow) return null;

    const existing = await this.db
      .prepare(
        `SELECT acted_differently, place_to_improve
         FROM call_turn_review
         WHERE call_id = ? AND turn_id = ?
         LIMIT 1`
      )
      .bind(input.callId, input.turnId)
      .first<{ acted_differently: string | null; place_to_improve: string | null }>();

    const actedDifferently =
      input.actedDifferently !== undefined
        ? input.actedDifferently
        : (existing?.acted_differently ?? null);
    const placeToImprove =
      input.placeToImprove !== undefined
        ? input.placeToImprove
        : (existing?.place_to_improve ?? null);

    await this.db
      .prepare(
        `INSERT INTO call_turn_review (
           call_id, turn_id, restaurant_id, acted_differently, place_to_improve, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id, turn_id) DO UPDATE SET
           acted_differently = excluded.acted_differently,
           place_to_improve = excluded.place_to_improve,
           updated_at = excluded.updated_at`
      )
      .bind(
        turnRow.call_id,
        turnRow.id,
        turnRow.restaurant_id,
        actedDifferently,
        placeToImprove,
        input.updatedAt
      )
      .run();

    return {
      callId: turnRow.call_id,
      turnId: turnRow.id,
      restaurantId: turnRow.restaurant_id,
      actedDifferently,
      placeToImprove,
      updatedAt: input.updatedAt,
    };
  }
}
