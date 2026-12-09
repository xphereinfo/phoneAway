import { AuraTtsAdapter } from "../adapters/aura-tts.js";
import { FluxSttAdapter, type WorkersAiRunner } from "../adapters/flux-stt.js";
import { KvD1MenuSourceAdapter } from "../adapters/kv-menu-source.js";
import { TicketOrderSinkAdapter } from "../adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../adapters/twilio-telephony.js";
import { WorkersAiLlmAdapter } from "../adapters/workers-ai-llm.js";
import { DeterministicOrderEngine } from "../ordering/order-engine.js";
import { D1KvCallStore } from "../storage/call-store.js";
import { parseRuntimeConfig, type Env } from "../types/env.js";
import { CallSessionCore } from "./call-session-core.js";

/**
 * Cloudflare Durable Object: one `CallSession` instance per inbound call (Section 6.1).
 * Holds the live Twilio Media Streams WebSocket, enforces single-use stream token
 * consumption, and runs `CallSessionCore` across the full call lifecycle.
 */
export class CallSession implements DurableObject {
  private readonly usedTokenNonces = new Set<string>();
  private activeCore: CallSessionCore | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        objectId: this.state.id.toString(),
        environment: this.env.ENVIRONMENT,
      });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const callId = request.headers.get("X-PhoneAway-Call-Id") ?? "";
    const providerCallId = request.headers.get("X-PhoneAway-Provider-Call-Id") ?? "";
    const restaurantId = request.headers.get("X-PhoneAway-Restaurant-Id") ?? "";
    const tokenNonce = request.headers.get("X-PhoneAway-Token-Nonce") ?? "";

    if (!callId || !providerCallId || !restaurantId || !tokenNonce) {
      return new Response("Missing call routing headers", { status: 400 });
    }

    // Single-use stream token replay check (Section 7 Step 4 & Section 15)
    if (this.usedTokenNonces.has(tokenNonce)) {
      return new Response("Stream token already used", { status: 403 });
    }
    // Only one Media Stream accepted per call (Section 10)
    if (this.activeCore !== null) {
      return new Response("Call stream already active", { status: 409 });
    }

    const store = new D1KvCallStore(this.env.DB, this.env.KV, this.env.R2);
    const restaurant = await store.getRestaurantById(restaurantId);
    if (!restaurant) {
      return new Response("Unknown restaurant", { status: 404 });
    }
    const callRecord = await store.getCallByProviderId(providerCallId);

    this.usedTokenNonces.add(tokenNonce);

    const config = parseRuntimeConfig(this.env);
    const aiRunner = this.env.AI as unknown as WorkersAiRunner;
    const core = new CallSessionCore(
      {
        callId,
        providerCallId,
        restaurant,
        callbackHash: callRecord?.fromHash ?? null,
      },
      {
        telephony: new TwilioTelephonyAdapter(),
        stt: new FluxSttAdapter(aiRunner),
        llm: new WorkersAiLlmAdapter(aiRunner),
        tts: new AuraTtsAdapter(aiRunner),
        menuSource: new KvD1MenuSourceAdapter(this.env.KV, this.env.DB, this.env.R2),
        store,
        config,
        orderEngine: new DeterministicOrderEngine(),
        orderSink: new TicketOrderSinkAdapter(store),
      }
    );

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    this.activeCore = core;
    core.attachSocket({
      send: (data: string) => server.send(data),
      close: (code?: number, reason?: string) => server.close(code, reason),
    });

    const silenceTimer = setInterval(() => {
      void core.checkSilenceTimeout();
    }, 1000);

    const cleanup = (reason: string) => {
      clearInterval(silenceTimer);
      void core.finalize(reason).finally(() => {
        this.activeCore = null;
      });
    };

    server.addEventListener("message", (evt) => {
      if (typeof evt.data === "string") {
        void core.handleRawStreamMessage(evt.data);
      }
    });

    server.addEventListener("close", () => cleanup("websocket_close"));
    server.addEventListener("error", () => cleanup("websocket_error"));

    return new Response(null, { status: 101, webSocket: client });
  }
}
