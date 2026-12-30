import { FluxSttAdapter, type WorkersAiRunner } from "../adapters/flux-stt.js";
import { createConfiguredTtsAdapter } from "../adapters/tts-router.js";
import { D1KvCatalogSource } from "../adapters/kv-catalog-source.js";
import { KvD1MenuSourceAdapter } from "../adapters/kv-menu-source.js";
import { TicketOrderSinkAdapter } from "../adapters/ticket-order-sink.js";
import { TwilioTelephonyAdapter } from "../adapters/twilio-telephony.js";
import { createConfiguredLlmAdapter } from "../adapters/llm-router.js";
import { DeterministicOrderEngine } from "../ordering/order-engine.js";
import { D1KvCallStore } from "../storage/call-store.js";
import { parseRuntimeConfig, type Env } from "../types/env.js";
import { CallSessionCore } from "./call-session-core.js";

const ISOLATE_GREETING_AUDIO_CACHE = new Map<string, Uint8Array>();
const ISOLATE_FILLER_AUDIO_CACHE = new Map<string, Uint8Array>();

/**
 * Cloudflare Durable Object: one `CallSession` instance per inbound call (Section 6.1).
 * Holds the live Twilio Media Streams WebSocket, verifies the signed single-use token
 * delivered in `start.customParameters.t`, enforces one stream per call, and runs
 * `CallSessionCore` across the full call lifecycle.
 */
export class CallSession implements DurableObject {
  private readonly usedTokenNonces = new Set<string>();
  private activeCore: CallSessionCore | null = null;
  private streamClaimed = false;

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

    if (!callId || !providerCallId || !restaurantId) {
      return new Response("Missing call routing headers", { status: 400 });
    }

    // Only one active Media Stream accepted per call (Section 10)
    if (this.activeCore !== null) {
      return new Response("Call stream already active", { status: 409 });
    }

    const store = new D1KvCallStore(this.env.DB, this.env.KV, this.env.R2);
    const menuSource = new KvD1MenuSourceAdapter(this.env.KV, this.env.DB, this.env.R2);
    const catalog = new D1KvCatalogSource(this.env.DB, this.env.KV, store, menuSource);
    const restaurant = await catalog.getRestaurant(restaurantId);
    if (!restaurant) {
      return new Response("Unknown restaurant", { status: 404 });
    }
    const callRecord = await store.getCallByProviderId(providerCallId);

    const config = parseRuntimeConfig(this.env);
    const aiRunner = this.env.AI as unknown as WorkersAiRunner;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;

    const releaseResources = (targetCore: CallSessionCore) => {
      if (watchdogTimer !== null) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      if (this.activeCore === targetCore) {
        this.activeCore = null;
      }
    };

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
        llm: createConfiguredLlmAdapter(this.env, aiRunner),
        tts: createConfiguredTtsAdapter(this.env, aiRunner),
        menuSource,
        catalog,
        store,
        config,
        streamTokenSecret: this.env.STREAM_TOKEN_SECRET ?? "",
        usedTokenNonces: this.usedTokenNonces,
        claimStreamForCall: () => {
          if (this.streamClaimed) return false;
          this.streamClaimed = true;
          return true;
        },
        startTimeoutMs: 5000,
        closeMarkGraceMs: 3000,
        greetingAudioCache: ISOLATE_GREETING_AUDIO_CACHE,
        fillerAudioCache: ISOLATE_FILLER_AUDIO_CACHE,
        onFinalized: () => releaseResources(core),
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

    watchdogTimer = setInterval(() => {
      void core.checkStartTimeout();
      void core.checkSilenceTimeout();
    }, 1000);

    const cleanup = (reason: string) => {
      if (watchdogTimer !== null) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      void core.finalize(reason).finally(() => {
        releaseResources(core);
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
