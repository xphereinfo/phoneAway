import { parseRuntimeConfig, type Env } from "./types/env.js";

export { CallSession } from "./durable-objects/call-session.js";

/**
 * Phase 0 scaffold for the stateless phoneAway Edge Worker.
 * Webhook verification, number routing, budget guard, and Media Stream handoff are wired in Phase 1.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const config = parseRuntimeConfig(env);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        service: "phoneAway",
        status: "ok",
        environment: config.environment,
        configVersion: config.configVersion,
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
