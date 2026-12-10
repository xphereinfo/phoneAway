import { describe, expect, it } from "vitest";
import { AuraTtsAdapter } from "../src/adapters/aura-tts.js";
import { parseFluxMessage } from "../src/adapters/flux-stt.js";
import {
  computeTwilioSignature,
  TwilioTelephonyAdapter,
} from "../src/adapters/twilio-telephony.js";
import {
  WorkersAiLlmAdapter,
  WorkersAiQuotaError,
} from "../src/adapters/workers-ai-llm.js";

describe("provider adapters (Phase 1)", () => {
  it("verifies Twilio X-Twilio-Signature HMAC-SHA1 and parses Media Streams messages", async () => {
    const adapter = new TwilioTelephonyAdapter();
    const authToken = "test-twilio-auth-token";
    const url = "https://phoneaway.example.workers.dev/webhooks/twilio/voice";
    const params = {
      CallSid: "CA_TEST_001",
      From: "+14105550199",
      To: "+14105550100",
    };

    const sig = await computeTwilioSignature(url, params, authToken);
    const req = new Request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": sig,
      },
      body: new URLSearchParams(params).toString(),
    });

    const parsed = await adapter.parseInbound(req.clone());
    expect(parsed.providerCallId).toBe("CA_TEST_001");
    expect(parsed.toE164).toBe("+14105550100");
    expect(await adapter.verify(req, parsed.rawParams, authToken)).toBe(true);
    expect(await adapter.verify(req, parsed.rawParams, "wrong-token")).toBe(false);

    const twiml = await adapter
      .answerWithStream(
        "wss://phoneaway.example.workers.dev/call/CA_TEST_001",
        "https://phoneaway.example.workers.dev/webhooks/twilio/action",
        { t: "tok" }
      )
      .text();
    expect(twiml).toContain("<Connect action=");
    expect(twiml).toContain('<Stream url="wss://phoneaway.example.workers.dev/call/CA_TEST_001">');
    expect(twiml).toContain('<Parameter name="t" value="tok"/>');

    // Parse Media Streams JSON frames
    const mediaEvent = adapter.parseStreamMessage(
      JSON.stringify({
        event: "media",
        streamSid: "MZ123",
        media: { track: "inbound", chunk: "1", timestamp: "20", payload: "//8=" },
      })
    );
    expect(mediaEvent?.type).toBe("media");
    if (mediaEvent?.type === "media") {
      expect(Array.from(mediaEvent.mulawPayload)).toEqual([0xff, 0xff]);
    }
  });

  it("parses Deepgram Flux turn events (StartOfTurn, EagerEndOfTurn, TurnResumed, EndOfTurn)", () => {
    expect(parseFluxMessage(JSON.stringify({ event: "StartOfTurn" }), 100)).toEqual({
      type: "turnStart",
      timestampMs: 100,
    });
    expect(
      parseFluxMessage(
        JSON.stringify({
          event: "EagerEndOfTurn",
          transcript: "What do you have?",
          end_of_turn_confidence: 0.72,
        }),
        200
      )
    ).toEqual({
      type: "eagerEnd",
      text: "What do you have?",
      confidence: 0.72,
      timestampMs: 200,
    });
    expect(parseFluxMessage(JSON.stringify({ event: "TurnResumed" }), 250)).toEqual({
      type: "turnResumed",
      timestampMs: 250,
    });
    expect(
      parseFluxMessage(
        JSON.stringify({
          event: "EndOfTurn",
          transcript: "What pizzas do you have?",
          end_of_turn_confidence: 0.94,
        }),
        300
      )
    ).toEqual({
      type: "turnEnd",
      text: "What pizzas do you have?",
      confidence: 0.94,
      timestampMs: 300,
    });
  });

  it("calls Aura-2 with 8 kHz mu-law direct output and tracks spoken characters", async () => {
    let capturedModel = "";
    let capturedInputs: Record<string, unknown> = {};
    const mockAi = {
      async run(model: string, inputs: Record<string, unknown>) {
        capturedModel = model;
        capturedInputs = inputs;
        return new Uint8Array(320).fill(0xff);
      },
    };

    const tts = new AuraTtsAdapter(mockAi);
    const res = await tts.speak("Hi there!", {
      model: "@cf/deepgram/aura-2-en",
      voice: "asteria",
      format: "mulaw",
      rate: 8000,
    });

    expect(capturedModel).toBe("@cf/deepgram/aura-2-en");
    expect(capturedInputs).toMatchObject({
      text: "Hi there!",
      speaker: "asteria",
      encoding: "mulaw",
      sample_rate: 8000,
      container: "none",
    });
    expect(res.audio.byteLength).toBe(320);
    expect(res.characters).toBe(9);
  });

  it("keeps WorkersAiLlmAdapter model config-driven and surfaces quota errors cleanly", async () => {
    const mockAi = {
      async run(model: string) {
        if (model === "quota-model") {
          throw new Error("429 Workers AI daily neuron quota exceeded");
        }
        return {
          response: "We have wood-fired pizzas, burgers, and salads.",
          usage: { prompt_tokens: 420, completion_tokens: 12 },
        };
      },
    };

    const llm = new WorkersAiLlmAdapter(mockAi);

    // Must not silently lock in a model when benchmark-pending
    await expect(
      llm.respond([{ role: "user", content: "hi" }], [], { model: "benchmark-pending" })
    ).rejects.toThrow("benchmark-pending");

    const ok = await llm.respond([{ role: "user", content: "What do you have?" }], [], {
      model: "@cf/example/benchmarked-model",
    });
    expect(ok.text).toContain("pizzas");
    expect(ok.usage.inputTokens).toBe(420);
    expect(ok.usage.outputTokens).toBe(12);

    await expect(
      llm.respond([{ role: "user", content: "hi" }], [], { model: "quota-model" })
    ).rejects.toBeInstanceOf(WorkersAiQuotaError);
  });
});
