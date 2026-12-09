import { TwilioTelephonyAdapter } from "./adapters/twilio-telephony.js";
import { D1KvCallStore } from "./storage/call-store.js";
import { parseRuntimeConfig, type Env } from "./types/env.js";
import { handleWorkerFetch } from "./worker-router.js";

export { CallSession } from "./durable-objects/call-session.js";

/**
 * phoneAway Edge Worker entrypoint (Option A, Section 6.1).
 * Stateless webhook verification, number-to-restaurant routing, budget guard,
 * and handoff to the per-call `CallSession` Durable Object.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const config = parseRuntimeConfig(env);
    const telephony = new TwilioTelephonyAdapter();
    const store = new D1KvCallStore(env.DB, env.KV, env.R2);

    const streamTokenSecret = env.STREAM_TOKEN_SECRET ?? "";
    const callerHashSalt = env.CALLER_HASH_SALT ?? "";

    // Refuse non-health traffic if signing secrets are missing in non-dev environments
    const url = new URL(request.url);
    if (url.pathname !== "/health" && !streamTokenSecret) {
      return new Response("STREAM_TOKEN_SECRET is not configured", { status: 500 });
    }

    return handleWorkerFetch(request, {
      telephony,
      store,
      config,
      twilioAuthToken: env.TWILIO_AUTH_TOKEN,
      streamTokenSecret,
      callerHashSalt,
      forwardToCallSession: async (callSid: string, forwardedReq: Request) => {
        const id = env.CALL_SESSION.idFromName(callSid);
        const stub = env.CALL_SESSION.get(id);
        return stub.fetch(forwardedReq);
      },
    });
  },
} satisfies ExportedHandler<Env>;
