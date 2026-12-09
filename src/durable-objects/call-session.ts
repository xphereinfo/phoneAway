import type { Env } from "../types/env.js";

/**
 * Phase 0 scaffold for the CallSession Durable Object (one instance per call).
 * Full Media Streams, audio conversion, Flux, Aura-2, and telemetry wiring are built in Phase 1.
 */
export class CallSession implements DurableObject {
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
    return new Response("CallSession WebSocket pipeline pending Phase 1", { status: 501 });
  }
}
