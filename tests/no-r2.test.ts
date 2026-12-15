import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { KvD1MenuSourceAdapter } from "../src/adapters/kv-menu-source.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { bytesToBase64 } from "../src/audio/mulaw.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../src/menu/loader.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import { D1KvCallStore } from "../src/storage/call-store.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

function createInMemoryKv(): KVNamespace {
  const map = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const val = map.get(key);
      if (val === undefined) return null;
      return type === "json" ? JSON.parse(val) : val;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
  } as unknown as KVNamespace;
}

class StubFlux implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  sendAudio(): void {}
  onEvent(l: SttEventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e: SttEvent): void {
    for (const l of this.listeners) l(e);
  }
  getAudioSeconds(): number {
    return 10;
  }
  async close(): Promise<void> {}
}

describe("Optional R2 support (no-R2 staging path + R2-ready recording hook)", () => {
  it("works cleanly without an R2 binding in D1KvCallStore and KvD1MenuSourceAdapter", async () => {
    const kv = createInMemoryKv();
    const dummyDb = {} as D1Database;

    const store = new D1KvCallStore(dummyDb, kv, undefined);
    expect(store.isRecordingEnabled()).toBe(false);
    expect(await store.saveCallRecording("rest/recordings/c1.wav", new Uint8Array([1, 2, 3]))).toBeNull();

    // Without R2, greeting audio is cached in KV so the next call does not synthesize it again.
    const sampleAudio = new Uint8Array([0xff, 0x7f, 0xaa, 0x55]);
    await store.putCachedGreetingAudio("rest-1:greeting:v1", sampleAudio);
    expect(await store.getCachedGreetingAudio("rest-1:greeting:v1")).toEqual(sampleAudio);
    expect(await kv.get("greeting-audio:rest-1:greeting:v1")).toBeTruthy();

    // Menu source adapter reads KV and returns null on miss without touching R2
    const menuSource = new KvD1MenuSourceAdapter(kv, dummyDb, undefined);
    expect(await menuSource.activeSnapshot("rest-missing")).toBeNull();

    const menu = JSON.parse(
      await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
    ) as MenuSnapshotV1;
    await kv.put(
      `${menu.restaurantId}:menu:active`,
      JSON.stringify({ snapshotId: "snap-1", checksum: "abc", menu })
    );
    const loaded = await menuSource.activeSnapshot(menu.restaurantId);
    expect(loaded?.menu.items.length).toBe(70);
  });

  it("keeps transcripts, orders, tickets, and telemetry working with no R2, and enables recording when R2 exists", async () => {
    const menu = JSON.parse(
      await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
    ) as MenuSnapshotV1;
    const checksum = await computeMenuChecksum(menu);
    const nowIso = "2026-12-09T18:00:00.000Z";
    const restaurant: Restaurant = {
      id: menu.restaurantId,
      name: menu.restaurantName,
      status: "test",
      timezone: "America/New_York",
      taxRateBps: 600,
      prepMinutes: 20,
      hours: DEFAULT_TEST_RESTAURANT_HOURS,
      holidayHours: null,
      transferE164: null,
      maxOrderCents: 25000,
      tapawayTenantId: null,
      tapawayLocationId: null,
      createdAt: nowIso,
    };

    const runCall = async (recordingEnabled: boolean) => {
      const store = await SqliteCallStore.create();
      store.setRecordingEnabled(recordingEnabled);
      store.seedRestaurant(restaurant, {
        id: "22222222-2222-4222-8222-222222222222",
        restaurantId: restaurant.id,
        e164: "+14105550100",
        provider: "twilio",
        providerSid: null,
        mode: "test",
        publishedE164: null,
        activeFrom: nowIso,
        activeTo: null,
      });
      const snapshotId = "33333333-3333-4333-8333-333333333333";
      store.seedMenuSnapshot(snapshotId, restaurant.id, 1, checksum, menu.items.length, menu.publishedAt);

      const callId = crypto.randomUUID();
      const providerCallId = `CA_NOR2_${recordingEnabled ? "ON" : "OFF"}`;
      await store.upsertCallStart({
        id: callId,
        restaurantId: restaurant.id,
        phoneNumberId: "22222222-2222-4222-8222-222222222222",
        provider: "twilio",
        providerCallId,
        fromHash: "h1",
        fromMasked: "***-***-0199",
        forwardedFromMasked: null,
        startedAt: nowIso,
        answeredAt: nowIso,
        endedAt: null,
        durationS: null,
        outcome: null,
        transferReason: null,
        menuSnapshotId: snapshotId,
        sttModel: "@cf/deepgram/flux",
        llmModel: "sim-model",
        ttsModel: "@cf/deepgram/aura-2-en",
        voice: "asteria",
        configVersion: "v0.1-phase2",
        latencyP50Ms: null,
        latencyP95Ms: null,
        bargeIns: 0,
        falseBargeIns: 0,
        neuronsUsed: 0,
        estCostMicrousd: 0,
        recordingR2Key: null,
        retentionUntil: null,
        evalConsent: false,
        createdAt: nowIso,
      });

      const flux = new StubFlux();
      const core = new CallSessionCore(
        { callId, providerCallId, restaurant },
        {
          telephony: new TwilioTelephonyAdapter(),
          stt: { name: "stub-flux", async open() { return flux; } },
          llm: {
            name: "stub-llm",
            async respond() {
              return {
                text: "",
                toolCalls: [
                  { id: "t1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } },
                  { id: "t2", name: "set_name", arguments: { first_name: "Sam" } },
                  { id: "t3", name: "read_back", arguments: {} },
                ],
                model: "sim-model",
                usage: { inputTokens: 400, outputTokens: 25 },
              };
            },
          },
          tts: {
            name: "stub-tts",
            async speak(text, o) {
              return {
                audio: new Uint8Array(160).fill(0xff),
                characters: text.length,
                firstAudioMs: 50,
                model: o.model,
                voice: o.voice,
              };
            },
          },
          menuSource: { name: "stub-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
          store,
          config: parseRuntimeConfig({ LLM_MODEL: "sim-model" }),
          streamTokenSecret: "no-r2-stream-secret",
          nowMs: () => Date.parse(nowIso),
        }
      );

      core.attachSocket({ send: () => {}, close: () => {} });
      const startToken = await mintStreamToken(
        providerCallId,
        restaurant.id,
        "no-r2-stream-secret",
        60,
        Date.parse(nowIso)
      );
      await core.handleRawStreamMessage(
        JSON.stringify({
          event: "start",
          streamSid: "MZ1",
          start: { streamSid: "MZ1", callSid: providerCallId, customParameters: { t: startToken } },
        })
      );
      await core.handleRawStreamMessage(
        JSON.stringify({
          event: "media",
          streamSid: "MZ1",
          media: { track: "inbound", payload: bytesToBase64(new Uint8Array(160).fill(0x7f)) },
        })
      );

      flux.emit({ type: "turnEnd", text: "Small margherita pizza for Sam", confidence: 0.95, timestampMs: Date.parse(nowIso) });
      await core.flushPendingTurns();
      flux.emit({ type: "turnEnd", text: "Yes", confidence: 0.98, timestampMs: Date.parse(nowIso) });
      await core.flushPendingTurns();
      await core.handleRawStreamMessage(
        JSON.stringify({ event: "stop", streamSid: "MZ1", stop: { callSid: providerCallId } })
      );

      const healthRes = await handleWorkerFetch(
        new Request("https://phoneaway-staging.example.workers.dev/health"),
        {
          telephony: new TwilioTelephonyAdapter(),
          store,
          config: parseRuntimeConfig({}),
          streamTokenSecret: "s",
          callerHashSalt: "c",
          forwardToCallSession: async () => new Response("ok"),
        }
      );
      const health = (await healthRes.json()) as { recordingEnabled: boolean };
      const callRow = (await store.getCallByProviderId(providerCallId))!;
      const order = core.getConfirmedOrder()!;
      const turns = store.db.prepare("SELECT COUNT(*) AS cnt FROM call_turn WHERE call_id = ?").get(callId) as { cnt: number };
      const savedRecordingCount = store.savedRecordings.size;

      store.close();
      return { health, callRow, order, turnCount: turns.cnt, savedRecordingCount };
    };

    // 1. Without R2: recording off, everything else works!
    const noR2 = await runCall(false);
    expect(noR2.health.recordingEnabled).toBe(false);
    expect(noR2.callRow.recordingR2Key).toBeNull();
    expect(noR2.savedRecordingCount).toBe(0);
    expect(noR2.order.status).toBe("submitted");
    expect(noR2.order.totalCents).toBe(1377);
    expect(noR2.turnCount).toBeGreaterThanOrEqual(5);
    expect(noR2.callRow.neuronsUsed).toBeGreaterThan(0);

    // 2. With R2 enabled: recording saved and recording_r2_key populated!
    const withR2 = await runCall(true);
    expect(withR2.health.recordingEnabled).toBe(true);
    expect(withR2.callRow.recordingR2Key).toMatch(/\/recordings\/.*\.mulaw$/);
    expect(withR2.savedRecordingCount).toBe(1);
  });
});
