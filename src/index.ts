import type { WorkersAiRunner } from "./adapters/flux-stt.js";
import { D1KvCatalogSource } from "./adapters/kv-catalog-source.js";
import { KvD1MenuSourceAdapter } from "./adapters/kv-menu-source.js";
import { TwilioTelephonyAdapter } from "./adapters/twilio-telephony.js";
import { createConfiguredLlmAdapter } from "./adapters/llm-router.js";
import { D1KvCallStore } from "./storage/call-store.js";
import { parseRuntimeConfig, type Env } from "./types/env.js";
import { handleWorkerFetch } from "./worker-router.js";

export { CallSession } from "./durable-objects/call-session.js";

/**
 * phoneAway Edge Worker entrypoint (Option A, Section 6.1).
 * Stateless webhook verification, number-to-restaurant routing, budget guard,
 * reviewer ticket routes, protected admin LLM benchmark route, and handoff to
 * the per-call `CallSession` Durable Object.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const config = parseRuntimeConfig(env);
    const telephony = new TwilioTelephonyAdapter();
    const store = new D1KvCallStore(env.DB, env.KV, env.R2);
    const menuSource = new KvD1MenuSourceAdapter(env.KV, env.DB, env.R2);
    const catalog = new D1KvCatalogSource(env.DB, env.KV, store, menuSource);
    const llm = createConfiguredLlmAdapter(env, env.AI as unknown as WorkersAiRunner);

    const streamTokenSecret = env.STREAM_TOKEN_SECRET ?? "";
    const callerHashSalt = env.CALLER_HASH_SALT ?? "";

    // Require STREAM_TOKEN_SECRET on telephony/stream paths
    const url = new URL(request.url);
    const requiresStreamSecret =
      url.pathname.startsWith("/webhooks/") || url.pathname.startsWith("/call/");
    if (requiresStreamSecret && !streamTokenSecret) {
      return new Response("STREAM_TOKEN_SECRET is not configured", { status: 500 });
    }

    return handleWorkerFetch(request, {
      telephony,
      store,
      config,
      twilioAuthToken: env.TWILIO_AUTH_TOKEN,
      streamTokenSecret,
      callerHashSalt,
      adminToken: env.ADMIN_TOKEN,
      llm,
      menuSource,
      catalog,
      forwardToCallSession: async (callSid: string, forwardedReq: Request) => {
        const id = env.CALL_SESSION.idFromName(callSid);
        const stub = env.CALL_SESSION.get(id);
        return stub.fetch(forwardedReq);
      },
    });
  },
} satisfies ExportedHandler<Env>;
