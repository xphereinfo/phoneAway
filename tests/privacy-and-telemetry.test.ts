import { describe, expect, it } from "vitest";
import {
  computeRetentionUntil,
  containsCardLikeDigits,
  hashPhoneNumber,
  maskPhoneNumber,
  redactCardNumbers,
} from "../src/security/privacy.js";
import { mintStreamToken, verifyStreamToken } from "../src/security/stream-token.js";
import {
  CallMetricsCollector,
  estimateFluxNeurons,
  estimateTtsNeurons,
  percentile,
} from "../src/telemetry/metrics.js";
import { splitIntoSentences } from "../src/voice/sentence-splitter.js";

describe("privacy, redaction, and retention (Sections 9, 15, D12)", () => {
  it("masks phone numbers to last 4 digits and hashes per restaurant", async () => {
    expect(maskPhoneNumber("+14105551234")).toBe("***-***-1234");
    expect(maskPhoneNumber(null)).toBe("unknown");

    const h1 = await hashPhoneNumber("+14105551234", "rest-1", "test-salt");
    const h2 = await hashPhoneNumber("+14105551234", "rest-2", "test-salt");
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(h2); // tenant-isolated hash
  });

  it("detects and redacts card-like digit runs while preserving normal numbers", () => {
    const spokenCard = "My card is 4111 1111 1111 1111 and expires soon";
    expect(containsCardLikeDigits(spokenCard)).toBe(true);
    expect(redactCardNumbers(spokenCard)).toBe("My card is [REDACTED_CARD] and expires soon");

    const normalOrder = "I want 2 large pizzas and my pickup is at 6:15, callback 410-555-1234";
    expect(containsCardLikeDigits(normalOrder)).toBe(false);
    expect(redactCardNumbers(normalOrder)).toBe(normalOrder);
  });

  it("computes 30-day UTC retention expiry by default (D12)", () => {
    const start = new Date("2026-12-09T12:00:00.000Z");
    expect(computeRetentionUntil(start)).toBe("2027-01-08T12:00:00.000Z");
  });
});

describe("single-use stream token (Section 7 Step 4 & Section 15)", () => {
  it("mints and verifies token bound to CallSid and rejects tampering, mismatch, or expiry", async () => {
    const secret = "unit-test-hmac-secret";
    const now = 1_700_000_000_000;
    const token = await mintStreamToken("CA123", "rest-1", secret, 60, now);

    const ok = await verifyStreamToken(token, "CA123", secret, now + 30_000);
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.payload.restaurantId).toBe("rest-1");
    }

    const wrongCall = await verifyStreamToken(token, "CA999", secret, now + 10_000);
    expect(wrongCall.valid).toBe(false);

    const expired = await verifyStreamToken(token, "CA123", secret, now + 61_000);
    expect(expired.valid).toBe(false);

    const tampered = `${token.slice(0, -2)}xx`;
    const badSig = await verifyStreamToken(tampered, "CA123", secret, now + 10_000);
    expect(badSig.valid).toBe(false);
  });
});

describe("latency, neuron, and cost telemetry (Sections 8 & 14)", () => {
  it("computes p50/p95 latencies and Section 14 neuron rates for Flux + Aura-2 vs Aura-1", () => {
    expect(percentile([600, 800, 900, 1100, 1800], 50)).toBe(900);
    expect(percentile([600, 800, 900, 1100, 1800], 95)).toBe(1800);
    expect(percentile([], 50)).toBeNull();

    // Table 18: Flux 700 neurons/min; Aura-2 2727.27/1k chars; Aura-1 1363.64/1k chars
    expect(estimateFluxNeurons(60)).toBe(700);
    expect(estimateTtsNeurons(1000, "@cf/deepgram/aura-2-en")).toBe(2728);
    expect(estimateTtsNeurons(1000, "@cf/deepgram/aura-1")).toBe(1364);

    const collector = new CallMetricsCollector("@cf/deepgram/aura-2-en");
    collector.addSttAudioSeconds(180); // 3 minutes -> 2100 Flux neurons
    collector.addTtsChars(1275); // ~half of 3 min @ 850 chars/min
    collector.addLlmUsage(4000, 60);
    collector.recordTurnLatency({
      turnSeq: 1,
      callerEotMs: 1000,
      llmStartMs: 1010,
      firstAudioSentMs: 1780,
      responseLatencyMs: 780,
    });
    collector.recordTurnLatency({
      turnSeq: 2,
      callerEotMs: 4000,
      llmStartMs: 4010,
      firstAudioSentMs: 5150,
      responseLatencyMs: 1150,
    });
    collector.recordBargeIn(false);

    const summary = collector.summarize(180);
    expect(summary.latencyP50Ms).toBe(780);
    expect(summary.latencyP95Ms).toBe(1150);
    expect(summary.sttNeurons).toBe(2100);
    expect(summary.ttsNeurons).toBe(3478);
    expect(summary.bargeIns).toBe(1);
    expect(summary.totalNeurons).toBeGreaterThan(5500);
    expect(summary.estCostMicrousd).toBeGreaterThan(0);
  });

  it("splits agent replies into clean sentence chunks for streaming TTS", () => {
    expect(splitIntoSentences("Sure! We have wood-fired pizzas. Would you like to hear prices?")).toEqual([
      "Sure!",
      "We have wood-fired pizzas.",
      "Would you like to hear prices?",
    ]);
    expect(splitIntoSentences("   ")).toEqual([]);
  });
});
