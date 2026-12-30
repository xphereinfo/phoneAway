import type { CatalogSource } from "./adapters/catalog-source.js";
import type { LlmAdapter } from "./adapters/llm.js";
import type { MenuSourceAdapter } from "./adapters/menu-source.js";
import { StoreCatalogSource } from "./adapters/store-catalog-source.js";
import type { InboundCallWebhook, TelephonyAdapter } from "./adapters/telephony.js";
import {
  ARCHITECTURE_CANDIDATE_MODELS,
  runBudgetGuardedWorkerBenchmark,
} from "./benchmark/llm-benchmark.js";
import { CACHED_LINES } from "./menu/spoken-format.js";
import {
  computeRetentionUntil,
  hashPhoneNumber,
  maskPhoneNumber,
} from "./security/privacy.js";
import {
  buildAdminSessionSetCookieHeader,
  constantTimeEqualStrings,
  mintAdminSessionCookieValue,
  sanitizeTicketsRedirect,
  verifyAdminAuth,
} from "./security/admin-auth.js";
import {
  verifyReviewerAccess,
  type AccessJwtVerifier,
} from "./security/reviewer-access.js";
import { mintStreamToken } from "./security/stream-token.js";
import {
  buildPickerHints,
  buildPickerPrompt,
  matchPickerInput,
  pickerFallbackText,
} from "./picker/restaurant-picker.js";
import type { CallStore } from "./storage/call-store.js";
import type { PhoneNumberMapping, PickerGroup, Restaurant } from "./types/domain.js";
import { logStructured } from "./telemetry/metrics.js";
import {
  renderOrderTicketHtml,
  renderTicketListHtml,
  renderTicketLoginHtml,
} from "./tickets/ticket-view.js";
import {
  buildCallListRows,
  formatNewYorkTime,
  renderTranscriptCallDetailHtml,
  renderTranscriptCallListHtml,
} from "./transcript-log/transcript-view.js";
import type { RuntimeConfig } from "./types/env.js";

const DEFAULT_TEST_RESTAURANT_ID = "11111111-1111-4111-8111-111111111111";

export interface WorkerRouterDeps {
  telephony: TelephonyAdapter;
  store: CallStore;
  config: RuntimeConfig;
  twilioAuthToken?: string;
  streamTokenSecret: string;
  callerHashSalt: string;
  /** Worker secret ADMIN_TOKEN protecting `/tickets`, `/phoneAwayTranscriptLog`, and `/admin/*` routes (never logged). */
  adminToken?: string;
  /** Optional LLM adapter for `POST /admin/benchmark`. */
  llm?: LlmAdapter;
  /** Optional MenuSourceAdapter for `POST /admin/benchmark`. */
  menuSource?: MenuSourceAdapter;
  /** Swappable restaurant + menu catalog. Defaults to a CallStore wrapper. */
  catalog?: CatalogSource;
  /** Route WebSocket upgrade to the per-call CallSession Durable Object. */
  forwardToCallSession: (callSid: string, request: Request) => Promise<Response>;
  nowMs?: () => number;
  /** Optional Cloudflare Access JWT verifier hook for offline tests. */
  verifyAccessJwt?: AccessJwtVerifier;
}

function catalogFromDeps(deps: WorkerRouterDeps): CatalogSource {
  return deps.catalog ?? new StoreCatalogSource(deps.store, deps.menuSource);
}

function playRestaurantPicker(
  deps: WorkerRouterDeps,
  url: URL,
  group: PickerGroup,
  attempt: number,
  invalidCount: number,
  prefix?: string
): Response {
  const actionUrl =
    `${url.origin}/webhooks/twilio/picker?attempt=${attempt}&invalid=${invalidCount}`;
  return deps.telephony.gatherSpeechAndDtmf({
    prompt: buildPickerPrompt(group, prefix),
    actionUrl,
    hints: buildPickerHints(group),
    timeoutSeconds: 5,
  });
}

async function pickerFallbackResponse(
  deps: WorkerRouterDeps,
  url: URL,
  group: PickerGroup,
  catalog: CatalogSource,
  gatherAgain = false
): Promise<Response> {
  let transferE164: string | null = null;
  for (const option of group.options) {
    const restaurant = await catalog.getRestaurant(option.restaurantId);
    if (restaurant?.transferE164) {
      transferE164 = restaurant.transferE164;
      break;
    }
  }

  const message = pickerFallbackText(group, Boolean(transferE164));
  if (gatherAgain) {
    return deps.telephony.gatherSpeechAndDtmf({
      prompt: message.replace(/ Goodbye\.$/, ""),
      actionUrl: `${url.origin}/webhooks/twilio/picker?attempt=3&invalid=0`,
      hints: buildPickerHints(group),
    });
  }
  if (transferE164) {
    return deps.telephony.transfer(transferE164, message);
  }
  return deps.telephony.sayAndHangup(message);
}

async function admitRestaurantCall(args: {
  deps: WorkerRouterDeps;
  url: URL;
  inbound: InboundCallWebhook;
  restaurant: Restaurant;
  phoneNumber: PhoneNumberMapping;
  nowMs: () => number;
}): Promise<Response> {
  const { deps, url, inbound, restaurant, phoneNumber, nowMs } = args;
  const nowDate = new Date(nowMs());
  const utcDate = nowDate.toISOString().slice(0, 10);

  const usedToday = await deps.store.getDailyNeurons(restaurant.id, utcDate);
  if (usedToday >= deps.config.dailyNeuronBudget) {
    logStructured("warn", "budget.guard_triggered", {
      restaurantId: restaurant.id,
      provider_call_id: inbound.providerCallId,
      neurons_used_today: usedToday,
      daily_budget: deps.config.dailyNeuronBudget,
    });

    if (restaurant.transferE164) {
      return deps.telephony.transfer(restaurant.transferE164, CACHED_LINES.quotaFallback);
    }
    return deps.telephony.sayAndHangup(CACHED_LINES.quotaFallbackNoTransfer);
  }

  const fromHash = await hashPhoneNumber(inbound.fromE164, restaurant.id, deps.callerHashSalt);
  const fromMasked = maskPhoneNumber(inbound.fromE164);
  const forwardedFromMasked = inbound.forwardedFromE164
    ? maskPhoneNumber(inbound.forwardedFromE164)
    : null;

  const { call } = await deps.store.upsertCallStart({
    id: crypto.randomUUID(),
    restaurantId: restaurant.id,
    phoneNumberId: phoneNumber.id,
    provider: inbound.provider,
    providerCallId: inbound.providerCallId,
    fromHash,
    fromMasked,
    forwardedFromMasked,
    startedAt: nowDate.toISOString(),
    answeredAt: nowDate.toISOString(),
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: null,
    sttModel: deps.config.sttModel,
    llmModel: deps.config.llmModel,
    ttsModel: deps.config.ttsModel,
    voice: deps.config.ttsVoice,
    configVersion: deps.config.configVersion,
    latencyP50Ms: null,
    latencyP95Ms: null,
    bargeIns: 0,
    falseBargeIns: 0,
    neuronsUsed: 0,
    estCostMicrousd: 0,
    recordingR2Key: null,
    retentionUntil: computeRetentionUntil(nowDate, deps.config.retentionDays),
    evalConsent: false,
    createdAt: nowDate.toISOString(),
  });

  const token = await mintStreamToken(
    inbound.providerCallId,
    call.restaurantId,
    deps.streamTokenSecret,
    60,
    nowMs()
  );

  const wsProtocol = url.protocol === "http:" ? "ws:" : "wss:";
  const streamUrl = `${wsProtocol}//${url.host}/call/${encodeURIComponent(inbound.providerCallId)}`;
  const actionUrl = `${url.origin}/webhooks/twilio/action`;

  logStructured("info", "webhook.voice_answered", {
    restaurantId: call.restaurantId,
    callId: call.id,
    provider_call_id: inbound.providerCallId,
    from_masked: fromMasked,
  });

  return deps.telephony.answerWithStream(streamUrl, actionUrl, {
    callId: call.id,
    restaurantId: call.restaurantId,
    t: token,
  });
}

function twilioWebhookAuthFailure(
  deps: WorkerRouterDeps
): Response | null {
  if (deps.twilioAuthToken) return null;
  if ((deps.config.environment ?? "development") === "development") return null;
  return new Response("Twilio webhook authentication is not configured", { status: 503 });
}

/**
 * Stateless Edge Worker request router (Section 6.1, Steps 1–4 & Step 12–13):
 * - GET  /health
 * - POST /webhooks/twilio/voice            (verify signature, map `To` -> restaurant, budget guard, mint 60s token as `<Parameter name="t"/>`, return TwiML)
 * - GET  /call/:callSid                    (verify known CallSid, forward WebSocket upgrade to CallSession DO; token verified on `start`)
 * - POST /webhooks/twilio/action           (return <Dial> on transfer or <Hangup/>)
 * - POST /webhooks/twilio/status           (deduplicated call status callback + fallback finalization)
 * - GET/POST /tickets/login                (browser login form setting 12h signed cookie)
 * - GET  /tickets & /tickets/:id           (ADMIN_TOKEN protected paginated reviewer tickets)
 * - GET  /phoneAwayTranscriptLog & /:id    (ADMIN_TOKEN protected staging transcript review log)
 * - POST /phoneAwayTranscriptLog/:id/review (save per-turn review notes into `call_turn_review`)
 * - POST /admin/benchmark                  (ADMIN_TOKEN protected Week 1 LLM benchmark with daily neuron budget guard)
 */
export async function handleWorkerFetch(
  request: Request,
  deps: WorkerRouterDeps
): Promise<Response> {
  const url = new URL(request.url);
  const nowMs = deps.nowMs ?? (() => Date.now());

  if (request.method === "GET" && url.pathname === "/health") {
    return Response.json({
      service: "phoneAway",
      status: "ok",
      environment: deps.config.environment,
      configVersion: deps.config.configVersion,
      sttModel: deps.config.sttModel,
      ttsProvider: deps.config.ttsProvider,
      ttsModel: deps.config.ttsModel,
      ttsVoice: deps.config.ttsVoice,
      llmProvider: deps.config.llmProvider,
      llmModel: deps.config.llmModel,
      llmFallbackModel: deps.config.llmFallbackModel ?? null,
      recordingEnabled: deps.store.isRecordingEnabled(),
    });
  }

  // Step 1–4: Inbound Twilio voice webhook
  if (request.method === "POST" && url.pathname === "/webhooks/twilio/voice") {
    const inbound = await deps.telephony.parseInbound(request);

    const voiceAuthFailure = twilioWebhookAuthFailure(deps);
    if (voiceAuthFailure) return voiceAuthFailure;
    if (deps.twilioAuthToken) {
      const validSig = await deps.telephony.verify(
        request,
        inbound.rawParams,
        deps.twilioAuthToken
      );
      if (!validSig) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
    }

    if (!inbound.providerCallId || !inbound.toE164) {
      return new Response("Missing CallSid or To", { status: 400 });
    }

    // Step 2: Identify routing strictly by `To` (never `ForwardedFrom`, never default restaurant).
    // Direct numbers skip the picker. Picker numbers play Gather first and do not load a menu yet.
    const catalog = catalogFromDeps(deps);
    const route = await catalog.lookupInboundRoute(inbound.toE164);
    if (!route) {
      return deps.telephony.sayAndHangup(CACHED_LINES.unknownNumber);
    }

    if (route.routingMode === "picker") {
      logStructured("info", "webhook.voice_picker", {
        restaurantId: "picker",
        pickerGroupId: route.pickerGroup.id,
        provider_call_id: inbound.providerCallId,
        option_count: route.pickerGroup.options.length,
      });
      return playRestaurantPicker(deps, url, route.pickerGroup, 1, 0);
    }

    if (route.restaurant.status === "paused" || route.restaurant.status === "offboarded") {
      return deps.telephony.sayAndHangup(CACHED_LINES.unknownNumber);
    }

    return admitRestaurantCall({
      deps,
      url,
      inbound,
      restaurant: route.restaurant,
      phoneNumber: route.phoneNumber,
      nowMs,
    });
  }

  // Picker Gather result: DTMF digit or spoken number/name, then start the chosen restaurant.
  if (request.method === "POST" && url.pathname === "/webhooks/twilio/picker") {
    const inbound = await deps.telephony.parseInbound(request);
    const pickerAuthFailure = twilioWebhookAuthFailure(deps);
    if (pickerAuthFailure) return pickerAuthFailure;
    if (deps.twilioAuthToken) {
      const validSig = await deps.telephony.verify(
        request,
        inbound.rawParams,
        deps.twilioAuthToken
      );
      if (!validSig) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
    }

    if (!inbound.providerCallId || !inbound.toE164) {
      return new Response("Missing CallSid or To", { status: 400 });
    }

    const catalog = catalogFromDeps(deps);
    const route = await catalog.lookupInboundRoute(inbound.toE164);
    if (!route || route.routingMode !== "picker") {
      return deps.telephony.sayAndHangup(CACHED_LINES.unknownNumber);
    }

    const attempt = Math.max(1, Number(url.searchParams.get("attempt") ?? "1") || 1);
    const invalidCount = Math.max(0, Number(url.searchParams.get("invalid") ?? "0") || 0);
    const match = matchPickerInput(
      route.pickerGroup,
      inbound.rawParams["Digits"],
      inbound.rawParams["SpeechResult"]
    );

    if (match.kind === "matched") {
      const restaurant = await catalog.getRestaurant(match.option.restaurantId);
      if (!restaurant || restaurant.status === "paused" || restaurant.status === "offboarded") {
        return playRestaurantPicker(
          deps,
          url,
          route.pickerGroup,
          attempt,
          invalidCount + 1,
          "That restaurant is not available right now."
        );
      }
      return admitRestaurantCall({
        deps,
        url,
        inbound,
        restaurant,
        phoneNumber: route.phoneNumber,
        nowMs,
      });
    }

    if (attempt >= 3) {
      return pickerFallbackResponse(deps, url, route.pickerGroup, catalog, false);
    }

    if (match.kind === "invalid") {
      if (invalidCount >= 2) {
        return pickerFallbackResponse(deps, url, route.pickerGroup, catalog, false);
      }
      return playRestaurantPicker(
        deps,
        url,
        route.pickerGroup,
        attempt,
        invalidCount + 1,
        "Sorry, I didn't catch that."
      );
    }

    // No input: repeat once, then a helpful fallback instead of a silent hangup.
    if (attempt < 2) {
      return playRestaurantPicker(
        deps,
        url,
        route.pickerGroup,
        attempt + 1,
        invalidCount,
        "I didn't get a selection."
      );
    }

    return pickerFallbackResponse(deps, url, route.pickerGroup, catalog, true);
  }

  // WebSocket upgrade route: GET /call/:callSid (no query token; Twilio strips <Stream> query strings).
  // Reject unknown CallSids here; CallSession verifies `customParameters.t` on the `start` message.
  if (request.method === "GET" && url.pathname.startsWith("/call/")) {
    const callSid = decodeURIComponent(url.pathname.slice("/call/".length)).trim();

    if (!callSid) {
      return new Response("Missing CallSid", { status: 400 });
    }

    const callRecord = await deps.store.getCallByProviderId(callSid);
    if (!callRecord) {
      return new Response("Call record not found", { status: 404 });
    }

    // Forward upgrade request with internal call routing headers to CallSession DO
    const headers = new Headers(request.headers);
    headers.set("X-PhoneAway-Call-Id", callRecord.id);
    headers.set("X-PhoneAway-Provider-Call-Id", callSid);
    headers.set("X-PhoneAway-Restaurant-Id", callRecord.restaurantId);

    const forwardedReq = new Request(request.url, {
      method: request.method,
      headers,
    });

    return deps.forwardToCallSession(callSid, forwardedReq);
  }

  // Step 12: Twilio Connect action URL — hangup or transfer via <Dial>
  if (request.method === "POST" && url.pathname === "/webhooks/twilio/action") {
    const inbound = await deps.telephony.parseInbound(request);
    const actionAuthFailure = twilioWebhookAuthFailure(deps);
    if (actionAuthFailure) return actionAuthFailure;
    if (deps.twilioAuthToken) {
      const validSig = await deps.telephony.verify(
        request,
        inbound.rawParams,
        deps.twilioAuthToken
      );
      if (!validSig) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
    }

    const call = inbound.providerCallId
      ? await deps.store.getCallByProviderId(inbound.providerCallId)
      : null;

    if (call && call.outcome === "transfer") {
      const restaurant = await catalogFromDeps(deps).getRestaurant(call.restaurantId);
      if (restaurant?.transferE164) {
        return deps.telephony.transfer(restaurant.transferE164);
      }
    }

    return deps.telephony.hangup();
  }

  // Step 13: Twilio status callback (deduplicated + fallback finalization for pre-stream drops)
  if (request.method === "POST" && url.pathname === "/webhooks/twilio/status") {
    const inbound = await deps.telephony.parseInbound(request);
    const statusAuthFailure = twilioWebhookAuthFailure(deps);
    if (statusAuthFailure) return statusAuthFailure;
    if (deps.twilioAuthToken) {
      const validSig = await deps.telephony.verify(
        request,
        inbound.rawParams,
        deps.twilioAuthToken
      );
      if (!validSig) {
        return new Response("Invalid Twilio signature", { status: 403 });
      }
    }

    const call = inbound.providerCallId
      ? await deps.store.getCallByProviderId(inbound.providerCallId)
      : null;

    if (call) {
      logStructured("info", "webhook.status_callback", {
        restaurantId: call.restaurantId,
        callId: call.id,
        call_status: inbound.callStatus,
      });

      const status = (inbound.callStatus ?? "").toLowerCase();
      const isTerminal =
        status === "completed" ||
        status === "failed" ||
        status === "busy" ||
        status === "no-answer" ||
        status === "canceled";

      if (isTerminal && !call.endedAt) {
        const endedAtMs = nowMs();
        const startedMs = Date.parse(call.startedAt);
        const durationS = Number.isFinite(startedMs)
          ? Math.max(0, Math.round((endedAtMs - startedMs) / 1000))
          : 0;
        const endedAt = new Date(endedAtMs).toISOString();
        const utcDate = endedAt.slice(0, 10);
        const outcome =
          status === "canceled" || status === "no-answer" || status === "busy"
            ? "abandoned"
            : "error";

        await deps.store.finalizeCall(call.id, call.restaurantId, utcDate, {
          endedAt,
          durationS,
          outcome,
          transferReason: null,
          menuSnapshotId: call.menuSnapshotId,
          recordingR2Key: call.recordingR2Key,
          retentionUntil: computeRetentionUntil(new Date(endedAtMs), deps.config.retentionDays),
          metrics: {
            turnCount: 0,
            latencyP50Ms: null,
            latencyP95Ms: null,
            sttMinutes: 0,
            ttsChars: 0,
            cartesiaTtsChars: 0,
            llmInputTokens: 0,
            llmOutputTokens: 0,
            bargeIns: 0,
            falseBargeIns: 0,
            sttNeurons: 0,
            ttsNeurons: 0,
            llmNeurons: 0,
            totalNeurons: 0,
            cartesiaEstCostMicrousd: 0,
            estCostMicrousd: 0,
          },
        });
      }
    }

    return new Response(null, { status: 204 });
  }

  // Browser login form for /tickets (sets HttpOnly, Secure, SameSite=Strict HMAC cookie, 12h expiry)
  if (url.pathname === "/tickets/login") {
    if (request.method === "GET") {
      const next = sanitizeTicketsRedirect(url.searchParams.get("next"));
      return new Response(renderTicketLoginHtml({ next }), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method === "POST") {
      let submittedToken = "";
      let nextPath: string | null = null;
      const contentType = request.headers.get("Content-Type") ?? "";

      if (contentType.includes("application/json")) {
        try {
          const body = (await request.json()) as { token?: unknown; next?: unknown };
          if (typeof body.token === "string") submittedToken = body.token;
          if (typeof body.next === "string") nextPath = body.next;
        } catch {
          return new Response(renderTicketLoginHtml({ error: "Invalid request." }), {
            status: 400,
            headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
          });
        }
      } else {
        const form = new URLSearchParams(await request.text());
        submittedToken = form.get("token") ?? "";
        nextPath = form.get("next");
      }

      const safeNext = sanitizeTicketsRedirect(nextPath);
      if (
        !deps.adminToken ||
        !submittedToken ||
        !constantTimeEqualStrings(submittedToken, deps.adminToken)
      ) {
        return new Response(
          renderTicketLoginHtml({ error: "Invalid admin token.", next: safeNext }),
          {
            status: 401,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          }
        );
      }

      const cookieValue = await mintAdminSessionCookieValue(deps.adminToken, nowMs());
      return new Response(null, {
        status: 303,
        headers: {
          Location: safeNext,
          "Set-Cookie": buildAdminSessionSetCookieHeader(cookieValue),
          "Cache-Control": "no-store",
        },
      });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  // Phase 2 Reviewer Ticket View (PA-008, Section 6.1 & 13: paginated, restaurant-scoped)
  // Always protected by ADMIN_TOKEN (Bearer header or signed 12h cookie from /tickets/login).
  if (request.method === "GET" && (url.pathname === "/tickets" || url.pathname.startsWith("/tickets/"))) {
    const auth = await verifyAdminAuth(request, deps.adminToken, {
      allowCookie: true,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      return new Response("Unauthorized. Sign in at /tickets/login or pass Authorization: Bearer <token>.", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer realm="phoneAway"',
          "Cache-Control": "no-store",
        },
      });
    }

    const access = await verifyReviewerAccess(request, {
      requireCloudflareAccess: deps.config.requireCloudflareAccess,
      allowedEmailSuffix: deps.config.cfAccessAllowedEmailSuffix,
      accessAud: deps.config.cfAccessAud,
      accessCertsUrl: deps.config.cfAccessCertsUrl,
      verifyJwt: deps.verifyAccessJwt,
    });
    if (!access.allowed) {
      return new Response(access.reason ?? "Unauthorized", { status: 401 });
    }
  }

  if (request.method === "GET" && url.pathname === "/tickets") {
    const restaurantId = url.searchParams.get("restaurantId") ?? "";
    if (!restaurantId) {
      return new Response("restaurantId query parameter is required", { status: 400 });
    }
    const restaurant = await catalogFromDeps(deps).getRestaurant(restaurantId);
    if (!restaurant) {
      return new Response("Restaurant not found", { status: 404 });
    }

    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "20") || 20));
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
    const orders = await deps.store.listOrders(restaurantId, limit, offset);

    if ((request.headers.get("Accept") ?? "").includes("application/json")) {
      return Response.json(
        { restaurantId, limit, offset, orders },
        { headers: { "Cache-Control": "no-store" } }
      );
    }
    return new Response(renderTicketListHtml(orders, restaurant, { limit, offset }), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (request.method === "GET" && url.pathname.startsWith("/tickets/")) {
    const orderId = decodeURIComponent(url.pathname.slice("/tickets/".length));
    const restaurantId = url.searchParams.get("restaurantId") ?? "";
    if (!orderId || !restaurantId) {
      return new Response("orderId and restaurantId are required", { status: 400 });
    }

    const restaurant = await catalogFromDeps(deps).getRestaurant(restaurantId);
    if (!restaurant) {
      return new Response("Restaurant not found", { status: 404 });
    }

    const order = await deps.store.getOrderById(orderId, restaurantId);
    if (!order) {
      return new Response("Order not found", { status: 404 });
    }

    if ((request.headers.get("Accept") ?? "").includes("application/json")) {
      return Response.json({ order }, { headers: { "Cache-Control": "no-store" } });
    }
    return new Response(renderOrderTicketHtml(order, restaurant), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  // Staging Transcript Review Log (/phoneAwayTranscriptLog)
  // Protected with the same ADMIN_TOKEN + 12h signed cookie from /tickets/login.
  // Signed-out browser visitors are redirected to /tickets/login?next=... and return after signing in.
  // Reads only from `call` and `call_turn`; review notes save exclusively to `call_turn_review`.
  const isTranscriptLogRoute =
    url.pathname === "/phoneAwayTranscriptLog" ||
    url.pathname.startsWith("/phoneAwayTranscriptLog/");
  if (isTranscriptLogRoute) {
    const auth = await verifyAdminAuth(request, deps.adminToken, {
      allowCookie: true,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      const wantsJson = (request.headers.get("Accept") ?? "").includes("application/json");
      const hasAuthHeader = request.headers.has("Authorization");
      if (request.method === "GET" && !wantsJson && !hasAuthHeader) {
        const nextTarget = `${url.pathname}${url.search}`;
        return new Response(null, {
          status: 302,
          headers: {
            Location: `/tickets/login?next=${encodeURIComponent(nextTarget)}`,
            "Cache-Control": "no-store",
          },
        });
      }
      return new Response(
        "Unauthorized. Sign in at /tickets/login or pass Authorization: Bearer <token>.",
        {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer realm="phoneAway"',
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const access = await verifyReviewerAccess(request, {
      requireCloudflareAccess: deps.config.requireCloudflareAccess,
      allowedEmailSuffix: deps.config.cfAccessAllowedEmailSuffix,
      accessAud: deps.config.cfAccessAud,
      accessCertsUrl: deps.config.cfAccessCertsUrl,
      verifyJwt: deps.verifyAccessJwt,
    });
    if (!access.allowed) {
      return new Response(access.reason ?? "Unauthorized", {
        status: 401,
        headers: { "Cache-Control": "no-store" },
      });
    }

    // List view: GET /phoneAwayTranscriptLog (and trailing slash)
    if (
      request.method === "GET" &&
      (url.pathname === "/phoneAwayTranscriptLog" || url.pathname === "/phoneAwayTranscriptLog/")
    ) {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "20") || 20));
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
      const page = await deps.store.listCallsForTranscriptLog(limit, offset);
      const rows = buildCallListRows(page.calls, page.turnsByCallId, page.reviewsByCallId);

      if ((request.headers.get("Accept") ?? "").includes("application/json")) {
        return Response.json(
          { limit, offset, total: page.total, calls: rows },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      return new Response(
        renderTranscriptCallListHtml(rows, { limit, offset, total: page.total }),
        {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const suffix = url.pathname.slice("/phoneAwayTranscriptLog/".length);
    const segments = suffix.split("/").filter((s) => s.length > 0);

    // Save review notes: POST /phoneAwayTranscriptLog/:callId/review
    if (request.method === "POST" && segments.length === 2 && segments[1] === "review") {
      let callId: string;
      try {
        callId = decodeURIComponent(segments[0]!);
      } catch {
        return new Response("Invalid callId", {
          status: 400,
          headers: { "Cache-Control": "no-store" },
        });
      }

      let turnId = "";
      let actedDifferently: string | null | undefined = undefined;
      let placeToImprove: string | null | undefined = undefined;
      const contentType = request.headers.get("Content-Type") ?? "";

      if (contentType.includes("application/json")) {
        try {
          const body = (await request.json()) as {
            turnId?: unknown;
            actedDifferently?: unknown;
            placeToImprove?: unknown;
          };
          if (typeof body.turnId === "string") turnId = body.turnId.trim();
          if (typeof body.actedDifferently === "string" || body.actedDifferently === null) {
            actedDifferently = body.actedDifferently;
          }
          if (typeof body.placeToImprove === "string" || body.placeToImprove === null) {
            placeToImprove = body.placeToImprove;
          }
        } catch {
          return Response.json(
            { error: "invalid_json_body" },
            { status: 400, headers: { "Cache-Control": "no-store" } }
          );
        }
      } else {
        const form = new URLSearchParams(await request.text());
        turnId = (form.get("turnId") ?? "").trim();
        if (form.has("actedDifferently")) {
          actedDifferently = form.get("actedDifferently") ?? "";
        }
        if (form.has("placeToImprove")) {
          placeToImprove = form.get("placeToImprove") ?? "";
        }
      }

      if (!turnId) {
        return new Response("turnId is required", {
          status: 400,
          headers: { "Cache-Control": "no-store" },
        });
      }

      const saved = await deps.store.upsertCallTurnReview({
        callId,
        turnId,
        actedDifferently,
        placeToImprove,
        updatedAt: new Date(nowMs()).toISOString(),
      });
      if (!saved) {
        return new Response("Turn not found for call", {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }

      if ((request.headers.get("Accept") ?? "").includes("application/json")) {
        return Response.json(
          {
            ok: true,
            review: saved,
            updatedAtDisplay: formatNewYorkTime(saved.updatedAt),
          },
          { status: 200, headers: { "Cache-Control": "no-store" } }
        );
      }

      return new Response(null, {
        status: 303,
        headers: {
          Location: `/phoneAwayTranscriptLog/${encodeURIComponent(callId)}#turn-${encodeURIComponent(turnId)}`,
          "Cache-Control": "no-store",
        },
      });
    }

    // Call detail view: GET /phoneAwayTranscriptLog/:callId
    if (request.method === "GET" && segments.length === 1) {
      let callId: string;
      try {
        callId = decodeURIComponent(segments[0]!);
      } catch {
        return new Response("Invalid callId", {
          status: 400,
          headers: { "Cache-Control": "no-store" },
        });
      }

      const detail = await deps.store.getCallTranscriptDetail(callId);
      if (!detail) {
        return new Response("Call not found", {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }

      if ((request.headers.get("Accept") ?? "").includes("application/json")) {
        return Response.json(detail, { headers: { "Cache-Control": "no-store" } });
      }

      return new Response(
        renderTranscriptCallDetailHtml(detail.call, detail.turns, detail.reviews),
        {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    return new Response("Not Found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }

  // Protected Admin Route: Week 1 Workers AI LLM Benchmark (PA-004)
  // Same ADMIN_TOKEN check (Authorization: Bearer <token>, constant-time compare, 401 otherwise).
  // Runs existing menu questions + tool-call check through the Worker's own AI binding.
  // Enforces the daily neuron budget guard before and during model execution.
  if (request.method === "POST" && url.pathname === "/admin/benchmark") {
    const auth = await verifyAdminAuth(request, deps.adminToken, {
      allowCookie: false,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      return Response.json(
        { error: "unauthorized" },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer realm="phoneAway"',
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (!deps.llm || !deps.menuSource) {
      return Response.json(
        { error: "benchmark_dependencies_unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    let body: {
      restaurantId?: string;
      models?: unknown;
      includeToolCallCheck?: boolean;
    } = {};
    try {
      const text = await request.text();
      if (text.trim()) {
        body = JSON.parse(text) as typeof body;
      }
    } catch {
      return Response.json(
        { error: "invalid_json_body" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    let candidateModels: string[];
    if (body.models === undefined) {
      candidateModels = [...ARCHITECTURE_CANDIDATE_MODELS];
    } else if (Array.isArray(body.models)) {
      candidateModels = body.models
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim());
      if (candidateModels.length === 0) {
        return Response.json(
          { error: "invalid_models", message: "models must be a non-empty array of model IDs" },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }
    } else {
      return Response.json(
        { error: "invalid_models", message: "models must be an array of model IDs" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const restaurantId =
      typeof body.restaurantId === "string" && body.restaurantId.trim()
        ? body.restaurantId.trim()
        : DEFAULT_TEST_RESTAURANT_ID;

    const catalog = catalogFromDeps(deps);
    const restaurant = await catalog.getRestaurant(restaurantId);
    if (!restaurant) {
      return Response.json(
        { error: "restaurant_not_found", restaurantId },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      );
    }

    const activeMenu = await catalog.getActiveMenu(restaurantId);
    if (!activeMenu) {
      return Response.json(
        {
          error: "active_menu_not_found",
          restaurantId,
          hint: "Run the staging seed (D1 + KV) before running the LLM benchmark.",
        },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      );
    }

    const nowDate = new Date(nowMs());
    const utcDate = nowDate.toISOString().slice(0, 10);
    const neuronsUsedBefore = await deps.store.getDailyNeurons(restaurantId, utcDate);

    if (neuronsUsedBefore >= deps.config.dailyNeuronBudget) {
      logStructured("warn", "admin.llm_benchmark_blocked_by_budget", {
        restaurantId,
        neurons_used_today: neuronsUsedBefore,
        daily_budget: deps.config.dailyNeuronBudget,
      });
      return Response.json(
        {
          error: "daily_neuron_budget_exceeded",
          restaurantId,
          dailyNeuronBudget: deps.config.dailyNeuronBudget,
          neuronsUsedToday: neuronsUsedBefore,
        },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      );
    }

    const report = await runBudgetGuardedWorkerBenchmark({
      adapter: deps.llm,
      candidateModels,
      restaurant,
      menuSnapshotId: activeMenu.snapshotId,
      menu: activeMenu.menu,
      currentConfigLlmModel: deps.config.llmModel,
      dailyNeuronBudget: deps.config.dailyNeuronBudget,
      neuronsUsedBefore,
      includeToolCallCheck: body.includeToolCallCheck !== false,
      nowIso: nowDate.toISOString(),
    });

    const totalIn = report.models.reduce((s, m) => s + m.tokens.input, 0);
    const totalOut = report.models.reduce((s, m) => s + m.tokens.output, 0);
    if (report.budget.neuronsUsedThisRun > 0 || totalIn > 0 || totalOut > 0) {
      await deps.store.recordBenchmarkUsage(restaurantId, utcDate, {
        inputTokens: totalIn,
        outputTokens: totalOut,
        neurons: report.budget.neuronsUsedThisRun,
        updatedAt: nowDate.toISOString(),
      });
    }

    logStructured("info", "admin.llm_benchmark_completed", {
      restaurantId,
      models_tested: report.models.length,
      neurons_used_this_run: report.budget.neuronsUsedThisRun,
      neurons_used_after: report.budget.neuronsUsedAfter,
      stopped_by_budget_guard: report.budget.stoppedByBudgetGuard,
    });

    return Response.json(report, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return new Response("Not Found", { status: 404 });
}
