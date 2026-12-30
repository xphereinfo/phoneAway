import { base64ToBytes, bytesToBase64 } from "../audio/mulaw.js";
import { constantTimeEqual } from "../security/stream-token.js";
import type {
  InboundCallWebhook,
  StreamSocketWriter,
  TelephonyAdapter,
  TelephonyStreamEvent,
} from "./telephony.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function twimlResponse(xmlBody: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>${xmlBody}</Response>`, {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8" },
  });
}

/**
 * Computes Twilio's `X-Twilio-Signature` HMAC-SHA1 over `url + sorted(key + value)`.
 */
export async function computeTwilioSignature(
  url: string,
  params: Record<string, string>,
  authToken: string
): Promise<string> {
  const sortedKeys = Object.keys(params).sort();
  let payload = url;
  for (const key of sortedKeys) {
    payload += key + (params[key] ?? "");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return bytesToBase64(new Uint8Array(mac));
}

/**
 * Twilio Media Streams telephony adapter (Section 6.2, PA-003).
 * Isolates all Twilio webhook verification, TwiML formatting, and Media Streams
 * WebSocket protocol details behind `TelephonyAdapter`.
 */
export class TwilioTelephonyAdapter implements TelephonyAdapter {
  readonly provider = "twilio" as const;

  async verify(
    request: Request,
    params: Record<string, string>,
    authToken: string
  ): Promise<boolean> {
    const provided = request.headers.get("X-Twilio-Signature");
    if (!provided || !authToken) return false;

    const expected = await computeTwilioSignature(request.url, params, authToken);
    const enc = new TextEncoder();
    return constantTimeEqual(enc.encode(provided), enc.encode(expected));
  }

  async parseInbound(request: Request): Promise<InboundCallWebhook> {
    const contentType = request.headers.get("Content-Type") ?? "";
    const params: Record<string, string> = {};

    if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(await request.text());
      for (const [k, v] of form.entries()) {
        params[k] = v;
      }
    } else if (contentType.includes("application/json")) {
      const body = (await request.json()) as Record<string, unknown>;
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === "string") params[k] = v;
      }
    } else {
      const url = new URL(request.url);
      for (const [k, v] of url.searchParams.entries()) {
        params[k] = v;
      }
    }

    return {
      provider: "twilio",
      providerCallId: params["CallSid"] ?? "",
      toE164: params["To"] ?? "",
      fromE164: params["From"] ?? "",
      forwardedFromE164: params["ForwardedFrom"] ?? null,
      callStatus: params["CallStatus"] ?? null,
      rawParams: params,
    };
  }

  answerWithStream(
    streamUrl: string,
    actionUrl: string,
    customParams: Record<string, string> = {}
  ): Response {
    const paramTags = Object.entries(customParams)
      .map(
        ([name, value]) =>
          `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`
      )
      .join("");

    const streamInner = paramTags
      ? `<Stream url="${escapeXml(streamUrl)}">${paramTags}</Stream>`
      : `<Stream url="${escapeXml(streamUrl)}"/>`;

    return twimlResponse(
      `<Connect action="${escapeXml(actionUrl)}">${streamInner}</Connect>`
    );
  }

  sayAndHangup(message: string): Response {
    return twimlResponse(`<Say>${escapeXml(message)}</Say><Hangup/>`);
  }

  gatherSpeechAndDtmf(options: {
    prompt: string;
    actionUrl: string;
    hints?: string;
    timeoutSeconds?: number;
  }): Response {
    const timeout = options.timeoutSeconds ?? 5;
    const hints = options.hints
      ? ` hints="${escapeXml(options.hints)}"`
      : "";
    return twimlResponse(
      `<Gather input="dtmf speech" numDigits="1" timeout="${timeout}" speechTimeout="auto" bargeIn="true" action="${escapeXml(options.actionUrl)}" method="POST"${hints}>` +
        `<Say>${escapeXml(options.prompt)}</Say>` +
        `</Gather>`
    );
  }

  transfer(toE164: string, announcement?: string): Response {
    const say = announcement ? `<Say>${escapeXml(announcement)}</Say>` : "";
    return twimlResponse(`${say}<Dial>${escapeXml(toE164)}</Dial>`);
  }

  hangup(): Response {
    return twimlResponse("<Hangup/>");
  }

  parseStreamMessage(raw: string): TelephonyStreamEvent | null {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }

    const event = parsed["event"];
    if (event === "connected") {
      return {
        type: "connected",
        protocol: typeof parsed["protocol"] === "string" ? parsed["protocol"] : undefined,
        version: typeof parsed["version"] === "string" ? parsed["version"] : undefined,
      };
    }

    if (event === "start") {
      const start = (parsed["start"] ?? {}) as Record<string, unknown>;
      const customRaw = (start["customParameters"] ?? {}) as Record<string, unknown>;
      const customParameters: Record<string, string> = {};
      for (const [k, v] of Object.entries(customRaw)) {
        if (typeof v === "string") customParameters[k] = v;
      }
      return {
        type: "start",
        streamSid: String(start["streamSid"] ?? parsed["streamSid"] ?? ""),
        callSid: String(start["callSid"] ?? ""),
        customParameters,
      };
    }

    if (event === "media") {
      const media = (parsed["media"] ?? {}) as Record<string, unknown>;
      const payloadStr = typeof media["payload"] === "string" ? media["payload"] : "";
      return {
        type: "media",
        streamSid: String(parsed["streamSid"] ?? ""),
        track: String(media["track"] ?? "inbound"),
        chunk: String(media["chunk"] ?? ""),
        timestampMs: Number(media["timestamp"] ?? 0) || 0,
        mulawPayload: payloadStr ? base64ToBytes(payloadStr) : new Uint8Array(0),
      };
    }

    if (event === "mark") {
      const markObj = (parsed["mark"] ?? {}) as Record<string, unknown>;
      return {
        type: "mark",
        streamSid: String(parsed["streamSid"] ?? ""),
        name: String(markObj["name"] ?? ""),
      };
    }

    if (event === "stop") {
      const stopObj = (parsed["stop"] ?? {}) as Record<string, unknown>;
      return {
        type: "stop",
        streamSid: String(parsed["streamSid"] ?? ""),
        callSid: String(stopObj["callSid"] ?? ""),
      };
    }

    if (event === "dtmf") {
      const dtmfObj = (parsed["dtmf"] ?? {}) as Record<string, unknown>;
      return {
        type: "dtmf",
        streamSid: String(parsed["streamSid"] ?? ""),
        digit: String(dtmfObj["digit"] ?? ""),
      };
    }

    return null;
  }

  sendAudio(socket: StreamSocketWriter, streamSid: string, mulawFrame: Uint8Array): void {
    socket.send(
      JSON.stringify({
        event: "media",
        streamSid,
        media: {
          payload: bytesToBase64(mulawFrame),
        },
      })
    );
  }

  clearAudio(socket: StreamSocketWriter, streamSid: string): void {
    socket.send(
      JSON.stringify({
        event: "clear",
        streamSid,
      })
    );
  }

  mark(socket: StreamSocketWriter, streamSid: string, name: string): void {
    socket.send(
      JSON.stringify({
        event: "mark",
        streamSid,
        mark: { name },
      })
    );
  }
}
