import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CallFinalizationUpdate,
  CallStore,
  RestaurantLookupResult,
} from "../../src/storage/call-store.js";
import type {
  CallOutcome,
  CallRecord,
  CallTurnRecord,
  PhoneNumberMapping,
  Restaurant,
  WeeklyHours,
} from "../../src/types/domain.js";

/**
 * Test implementation of `CallStore` backed by real SQLite (`node:sqlite`)
 * running the actual `migrations/0001_initial_schema.sql` schema.
 */
export class SqliteCallStore implements CallStore {
  private readonly greetingCache = new Map<string, Uint8Array>();

  constructor(public readonly db: DatabaseSync) {}

  static async create(): Promise<SqliteCallStore> {
    const db = new DatabaseSync(":memory:");
    const sql = await readFile(
      resolve(process.cwd(), "migrations/0001_initial_schema.sql"),
      "utf8"
    );
    db.exec(sql);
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
           p.active_to AS pn_active_to
         FROM phone_number p
         INNER JOIN restaurant r ON r.id = p.restaurant_id
         WHERE p.e164 = ? AND p.active_to IS NULL
         LIMIT 1`
      )
      .get(e164) as Record<string, unknown> | undefined;

    if (!row) return null;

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

  async finalizeCall(
    callId: string,
    restaurantId: string,
    utcDate: string,
    update: CallFinalizationUpdate
  ): Promise<void> {
    const m = update.metrics;
    const callMinutes = Number((update.durationS / 60).toFixed(4));
    const estCostCents = Math.round(m.estCostMicrousd / 10_000);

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
      .run(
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
      );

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

  async getCachedGreetingAudio(cacheKey: string): Promise<Uint8Array | null> {
    return this.greetingCache.get(cacheKey) ?? null;
  }

  async putCachedGreetingAudio(cacheKey: string, mulawAudio: Uint8Array): Promise<void> {
    this.greetingCache.set(cacheKey, mulawAudio);
  }

  close(): void {
    this.db.close();
  }
}
