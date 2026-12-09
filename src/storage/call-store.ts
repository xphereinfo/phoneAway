import type {
  CallOutcome,
  CallRecord,
  CallTurnRecord,
  PhoneNumberMapping,
  Restaurant,
  WeeklyHours,
} from "../types/domain.js";
import type { CallMetricsSummary } from "../telemetry/metrics.js";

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
  retentionUntil: string;
  metrics: CallMetricsSummary;
}

/**
 * Storage contract used by the Edge Worker and CallSession Durable Object.
 * Every query is strictly scoped to `restaurant_id` (R9, Section 6.3, 13).
 */
export interface CallStore {
  lookupRestaurantByNumber(e164: string): Promise<RestaurantLookupResult | null>;
  getRestaurantById(restaurantId: string): Promise<Restaurant | null>;
  getDailyNeurons(restaurantId: string, utcDate: string): Promise<number>;
  getCallByProviderId(providerCallId: string): Promise<CallRecord | null>;
  upsertCallStart(record: CallRecord): Promise<{ call: CallRecord; created: boolean }>;
  recordCallTurn(turn: CallTurnRecord): Promise<void>;
  finalizeCall(
    callId: string,
    restaurantId: string,
    utcDate: string,
    update: CallFinalizationUpdate
  ): Promise<void>;
  getCachedGreetingAudio(cacheKey: string): Promise<Uint8Array | null>;
  putCachedGreetingAudio(cacheKey: string, mulawAudio: Uint8Array): Promise<void>;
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

/**
 * Production/staging Cloudflare D1 + KV + R2 implementation of `CallStore`.
 */
export class D1KvCallStore implements CallStore {
  constructor(
    private readonly db: D1Database,
    private readonly kv: KVNamespace,
    private readonly r2: R2Bucket
  ) {}

  async lookupRestaurantByNumber(e164: string): Promise<RestaurantLookupResult | null> {
    if (!e164) return null;

    // Fast path: KV number map cache (`num:{e164}`)
    const kvKey = `num:${e164}`;
    const cached = await this.kv.get(kvKey, "json");
    if (cached && typeof cached === "object" && "restaurant" in cached && "phoneNumber" in cached) {
      return cached as RestaurantLookupResult;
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
           p.active_to AS pn_active_to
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
        }
      >();

    if (!row) return null;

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

  async finalizeCall(
    callId: string,
    restaurantId: string,
    utcDate: string,
    update: CallFinalizationUpdate
  ): Promise<void> {
    const m = update.metrics;
    const callMinutes = Number((update.durationS / 60).toFixed(4));
    const estCostCents = Math.round(m.estCostMicrousd / 10_000);

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE call
           SET ended_at = ?, duration_s = ?, outcome = ?, transfer_reason = ?,
               menu_snapshot_id = COALESCE(?, menu_snapshot_id),
               latency_p50_ms = ?, latency_p95_ms = ?,
               barge_ins = ?, false_barge_ins = ?,
               neurons_used = ?, est_cost_microusd = ?, retention_until = ?
           WHERE id = ? AND restaurant_id = ?`
        )
        .bind(
          update.endedAt,
          update.durationS,
          update.outcome,
          update.transferReason,
          update.menuSnapshotId,
          m.latencyP50Ms,
          m.latencyP95Ms,
          m.bargeIns,
          m.falseBargeIns,
          m.totalNeurons,
          m.estCostMicrousd,
          update.retentionUntil,
          callId,
          restaurantId
        ),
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
        ),
    ]);
  }

  async getCachedGreetingAudio(cacheKey: string): Promise<Uint8Array | null> {
    const obj = await this.r2.get(cacheKey);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async putCachedGreetingAudio(cacheKey: string, mulawAudio: Uint8Array): Promise<void> {
    await this.r2.put(cacheKey, mulawAudio, {
      httpMetadata: { contentType: "audio/basic" },
    });
  }
}
