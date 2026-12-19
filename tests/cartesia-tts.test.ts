import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkersAiRunner } from "../src/adapters/flux-stt.js";
import {
  CartesiaTtsAdapter,
  CARTESIA_DEFAULT_MODEL,
  CARTESIA_DEFAULT_VOICE,
  CARTESIA_TTS_BYTES_URL,
  CARTESIA_VERSION,
} from "../src/adapters/cartesia-tts.js";
import { createConfiguredTtsAdapter, FallbackTtsAdapter } from "../src/adapters/tts-router.js";
import { AuraTtsAdapter } from "../src/adapters/aura-tts.js";
import { handleWorkerFetch } from "../src/worker-router.js";
import type { CallStore } from "../src/storage/call-store.js";
import type { TelephonyAdapter } from "../src/adapters/telephony.js";
import {
  CallMetricsCollector,
  estimateCartesiaTtsCostMicrousd,
  estimateTtsNeurons,
} from "../src/telemetry/metrics.js";
import {
  parseRuntimeConfig,
  ttsCacheFingerprint,
  WORKERS_AI_AURA2_MODEL,
} from "../src/types/env.js";

const TEST_KEY = "test-cartesia-key";
const SPEAK_OPTS = {
  model: CARTESIA_DEFAULT_MODEL,
  voice: CARTESIA_DEFAULT_VOICE,
  format: "mulaw" as const,
  rate: 8000 as const,
};

function mulawStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function hangingStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Never enqueue or close; barge-in / timeout must cancel the reader.
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Cartesia Sonic TTS adapter", () => {
  it("posts Sonic bytes with Cartesia headers and Twilio mu-law output_format", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(CARTESIA_TTS_BYTES_URL);
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("Cartesia-Version")).toBe(CARTESIA_VERSION);
      expect(headers.get("X-API-Key")).toBe(TEST_KEY);
      expect(headers.get("Content-Type")).toBe("application/json");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        model_id: "sonic-3.6",
        transcript: "Hi there!",
        voice: CARTESIA_DEFAULT_VOICE,
        output_format: { container: "raw", encoding: "pcm_mulaw", sample_rate: 8000 },
      });
      expect(JSON.stringify(body)).not.toContain(TEST_KEY);
      return new Response(mulawStream([new Uint8Array(160).fill(0x7f)]), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tts = new CartesiaTtsAdapter(TEST_KEY);
    const result = await tts.speak("Hi there!", SPEAK_OPTS);
    expect(result.characters).toBe(9);
    expect(result.audio.byteLength).toBe(160);
    expect(result.provider).toBe("cartesia");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("streams raw 8 kHz mu-law chunks through onAudioChunk", async () => {
    const first = new Uint8Array(80).fill(0x11);
    const second = new Uint8Array(80).fill(0x22);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(mulawStream([first, second]), { status: 200 }))
    );

    const seen: number[] = [];
    const tts = new CartesiaTtsAdapter(TEST_KEY);
    const result = await tts.speak("Stream this.", {
      ...SPEAK_OPTS,
      onAudioChunk: (chunk) => {
        seen.push(chunk.byteLength);
      },
    });

    expect(seen).toEqual([80, 80]);
    expect(result.streamed).toBe(true);
    expect(result.audio.byteLength).toBe(160);
    expect(result.audio[0]).toBe(0x11);
    expect(result.audio[80]).toBe(0x22);
    expect(result.firstAudioMs).toBeGreaterThanOrEqual(0);
  });

  it("cancels an in-flight Cartesia stream on AbortSignal barge-in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(hangingStream(), { status: 200 }))
    );

    const controller = new AbortController();
    const tts = new CartesiaTtsAdapter(TEST_KEY, 5_000);
    const pending = tts.speak("Please hold.", { ...SPEAK_OPTS, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("TTS provider toggle and Aura-2 fallback", () => {
  it("defaults to workers-ai Aura-2 and keeps existing deployments unchanged", () => {
    const unset = parseRuntimeConfig({});
    expect(unset.ttsProvider).toBe("workers-ai");
    expect(unset.ttsModel).toBe(WORKERS_AI_AURA2_MODEL);
    expect(unset.ttsVoice).toBe("helena");
    expect(unset.ttsFallbackVoice).toBe("luna");

    const cartesia = parseRuntimeConfig({
      TTS_PROVIDER: "cartesia",
      CARTESIA_API_KEY: TEST_KEY,
      TTS_MODEL: "@cf/deepgram/aura-2-en",
      TTS_VOICE: "helena",
    });
    expect(cartesia.ttsProvider).toBe("cartesia");
    expect(cartesia.ttsModel).toBe("sonic-3.6");
    expect(cartesia.ttsVoice).toBe(CARTESIA_DEFAULT_VOICE);
    expect(JSON.stringify(cartesia)).not.toContain(TEST_KEY);

    const named = parseRuntimeConfig({
      TTS_PROVIDER: "Cartesia",
      CARTESIA_API_KEY: TEST_KEY,
      TTS_MODEL: "sonic-3.5",
      TTS_VOICE: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      TTS_FALLBACK_VOICE: "luna",
    });
    expect(named.ttsModel).toBe("sonic-3.5");
    expect(named.ttsVoice).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

    const missingKey = parseRuntimeConfig({
      TTS_PROVIDER: "cartesia",
      TTS_MODEL: "sonic-3.6",
      TTS_VOICE: CARTESIA_DEFAULT_VOICE,
    });
    expect(missingKey.ttsProvider).toBe("workers-ai");
    expect(missingKey.ttsModel).toBe(WORKERS_AI_AURA2_MODEL);
    expect(missingKey.ttsVoice).toBe("helena");
  });

  it("builds Aura-2 when Cartesia is requested without a key, and FallbackTtsAdapter when the key is present", () => {
    const ai: WorkersAiRunner = { async run() { return new Uint8Array(0); } };
    expect(createConfiguredTtsAdapter({}, ai)).toBeInstanceOf(AuraTtsAdapter);
    expect(
      createConfiguredTtsAdapter({ TTS_PROVIDER: "cartesia" }, ai)
    ).toBeInstanceOf(AuraTtsAdapter);
    expect(
      createConfiguredTtsAdapter(
        { TTS_PROVIDER: "cartesia", CARTESIA_API_KEY: TEST_KEY },
        ai
      )
    ).toBeInstanceOf(FallbackTtsAdapter);
  });

  it("falls back to Aura-2 on Cartesia 429, 402, 5xx, and network errors", async () => {
    const auraCalls: Array<{ model: string; voice: string }> = [];
    const ai: WorkersAiRunner = {
      async run(model, inputs) {
        auraCalls.push({ model, voice: String(inputs["speaker"]) });
        return new Uint8Array(160).fill(0x55);
      },
    };

    const adapter = createConfiguredTtsAdapter(
      {
        TTS_PROVIDER: "cartesia",
        CARTESIA_API_KEY: TEST_KEY,
        TTS_FALLBACK_VOICE: "luna",
      },
      ai
    );

    for (const status of [429, 402, 503]) {
      auraCalls.length = 0;
      vi.stubGlobal("fetch", vi.fn(async () => new Response("quota", { status })));
      const result = await adapter.speak("Need a fallback.", SPEAK_OPTS);
      expect(result.fallbackUsed).toBe(true);
      expect(result.provider).toBe("workers-ai");
      expect(result.audio.byteLength).toBe(160);
      expect(auraCalls).toEqual([{ model: WORKERS_AI_AURA2_MODEL, voice: "luna" }]);
    }

    auraCalls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      })
    );
    const networked = await adapter.speak("Network down.", SPEAK_OPTS);
    expect(networked.fallbackUsed).toBe(true);
    expect(auraCalls).toEqual([{ model: WORKERS_AI_AURA2_MODEL, voice: "luna" }]);
  });

  it("falls back to Aura-2 when Cartesia times out before audio starts", async () => {
    const auraCalls: string[] = [];
    const ai: WorkersAiRunner = {
      async run(model) {
        auraCalls.push(model);
        return new Uint8Array(160).fill(0x44);
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          })
      )
    );
    const adapter = new FallbackTtsAdapter(
      new CartesiaTtsAdapter(TEST_KEY, 30),
      new AuraTtsAdapter(ai),
      WORKERS_AI_AURA2_MODEL,
      "luna"
    );
    const result = await adapter.speak("Timeout please.", SPEAK_OPTS);
    expect(result.fallbackUsed).toBe(true);
    expect(result.provider).toBe("workers-ai");
    expect(auraCalls).toEqual([WORKERS_AI_AURA2_MODEL]);
  });

  it("does not fall back on barge-in abort", async () => {
    const ai: WorkersAiRunner = {
      async run() {
        throw new Error("Aura-2 should not run after barge-in");
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(hangingStream(), { status: 200 }))
    );
    const adapter = createConfiguredTtsAdapter(
      { TTS_PROVIDER: "cartesia", CARTESIA_API_KEY: TEST_KEY },
      ai
    );
    const controller = new AbortController();
    const pending = adapter.speak("Stop.", { ...SPEAK_OPTS, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("synthesizes via Aura-2 when TTS_PROVIDER=cartesia and the key is missing", async () => {
    const voices: string[] = [];
    const ai: WorkersAiRunner = {
      async run(_model, inputs) {
        voices.push(String(inputs["speaker"]));
        return new Uint8Array(80).fill(0x33);
      },
    };
    const adapter = createConfiguredTtsAdapter({ TTS_PROVIDER: "cartesia", TTS_VOICE: "helena" }, ai);
    const result = await adapter.speak("Hello from fallback.", {
      model: WORKERS_AI_AURA2_MODEL,
      voice: "helena",
      format: "mulaw",
      rate: 8000,
    });
    expect(result.audio.byteLength).toBe(80);
    expect(voices).toEqual(["helena"]);
  });
});

describe("TTS cache keys, health, and cost accounting", () => {
  it("isolates greeting and filler cache keys by provider, model, and voice", () => {
    const aura = parseRuntimeConfig({});
    const cartesia = parseRuntimeConfig({
      TTS_PROVIDER: "cartesia",
      CARTESIA_API_KEY: TEST_KEY,
    });
    const auraKey = ttsCacheFingerprint(aura);
    const cartesiaKey = ttsCacheFingerprint(cartesia);
    expect(auraKey).toBe("workers-ai:@cf/deepgram/aura-2-en:helena");
    expect(cartesiaKey).toBe(`cartesia:sonic-3.6:${CARTESIA_DEFAULT_VOICE}`);
    expect(auraKey).not.toBe(cartesiaKey);
    expect(`rest-1:greeting:${auraKey}:v1`).toContain("workers-ai");
    expect(`filler:${cartesiaKey}:v1`).toContain("cartesia");
  });

  it("exposes ttsProvider, ttsModel, and ttsVoice on /health without leaking secrets", async () => {
    const res = await handleWorkerFetch(new Request("https://phoneaway.example/health"), {
      telephony: {} as TelephonyAdapter,
      store: { isRecordingEnabled: () => false } as CallStore,
      config: parseRuntimeConfig({
        TTS_PROVIDER: "cartesia",
        CARTESIA_API_KEY: TEST_KEY,
      }),
      streamTokenSecret: "s",
      callerHashSalt: "c",
      forwardToCallSession: async () => new Response("ok"),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ttsProvider: "cartesia",
      ttsModel: "sonic-3.6",
      ttsVoice: CARTESIA_DEFAULT_VOICE,
    });
    expect(JSON.stringify(body)).not.toContain(TEST_KEY);
    expect(JSON.stringify(body)).not.toContain("CARTESIA_API_KEY");
  });

  it("counts Aura-2 neurons only when Aura runs, and tracks Cartesia chars and estimated cost", () => {
    expect(estimateTtsNeurons(1000, "@cf/deepgram/aura-2-en")).toBe(2728);
    expect(estimateTtsNeurons(1000, "sonic-3.6")).toBe(0);
    expect(estimateCartesiaTtsCostMicrousd(1000)).toBe(50_000);

    const collector = new CallMetricsCollector("sonic-3.6");
    collector.addTtsChars(200, "cartesia");
    collector.addTtsChars(100, "workers-ai");
    const summary = collector.summarize(60);
    expect(summary.ttsChars).toBe(300);
    expect(summary.cartesiaTtsChars).toBe(200);
    expect(summary.ttsNeurons).toBe(estimateTtsNeurons(100, "@cf/deepgram/aura-2-en"));
    expect(summary.cartesiaEstCostMicrousd).toBe(10_000);
    expect(summary.estCostMicrousd).toBeGreaterThan(summary.cartesiaEstCostMicrousd);
  });
});
