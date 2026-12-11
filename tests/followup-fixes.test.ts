import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage } from "../src/adapters/llm.js";
import type { SttEvent, SttEventListener, SttSession } from "../src/adapters/stt.js";
import type { TtsAdapter } from "../src/adapters/tts.js";
import { TwilioTelephonyAdapter } from "../src/adapters/twilio-telephony.js";
import { CallSessionCore } from "../src/durable-objects/call-session-core.js";
import { computeMenuChecksum } from "../src/menu/validator.js";
import { isNameSupportedByCallerSpeech } from "../src/ordering/tools.js";
import { mintStreamToken } from "../src/security/stream-token.js";
import type { Restaurant } from "../src/types/domain.js";
import { parseRuntimeConfig } from "../src/types/env.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";
import { SqliteCallStore } from "./helpers/sqlite-call-store.js";

const TEST_RESTAURANT: Restaurant = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Cedar & Spice Kitchen",
  status: "test",
  timezone: "America/New_York",
  taxRateBps: 600,
  prepMinutes: 20,
  hours: {
    sun: [{ open: "12:00", close: "20:00", lastOrderCutoffMinutes: 20 }],
    mon: [],
    tue: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    wed: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    thu: [{ open: "11:00", close: "21:30", lastOrderCutoffMinutes: 15 }],
    fri: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
    sat: [{ open: "11:00", close: "22:30", lastOrderCutoffMinutes: 15 }],
  },
  holidayHours: null,
  transferE164: "+14105550999",
  maxOrderCents: 25000,
  tapawayTenantId: null,
  tapawayLocationId: null,
  createdAt: "2026-12-09T12:00:00Z",
};

class MockFlux implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  sendAudio(): void {}
  onEvent(l: SttEventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e: SttEvent): void {
    for (const l of this.listeners) l(e);
  }
  getAudioSeconds(): number {
    return 10;
  }
  async close(): Promise<void> {}
}

async function loadTestMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

async function createFollowupHarness(opts: {
  llm: LlmAdapter;
  menuOverride?: MenuSnapshotV1;
}) {
  const menu = opts.menuOverride ?? (await loadTestMenu());
  const checksum = await computeMenuChecksum(menu);
  const snapshotId = "33333333-3333-4333-8333-333333333333";
  const callId = crypto.randomUUID();
  const providerCallId = `CA_FUP_${callId.slice(0, 8)}`;
  let clockMs = Date.parse("2026-12-11T17:51:00.000Z");

  const store = await SqliteCallStore.create();
  store.seedRestaurant(TEST_RESTAURANT, {
    id: "22222222-2222-4222-8222-222222222222",
    restaurantId: TEST_RESTAURANT.id,
    e164: "+14105550100",
    provider: "twilio",
    providerSid: "PN_FUP",
    mode: "test",
    publishedE164: null,
    activeFrom: new Date(clockMs).toISOString(),
    activeTo: null,
  });
  store.seedMenuSnapshot(snapshotId, TEST_RESTAURANT.id, 1, checksum, menu.items.length, menu.publishedAt);
  await store.upsertCallStart({
    id: callId,
    restaurantId: TEST_RESTAURANT.id,
    phoneNumberId: "22222222-2222-4222-8222-222222222222",
    provider: "twilio",
    providerCallId,
    fromHash: "hash_fup",
    fromMasked: "***-***-0199",
    forwardedFromMasked: null,
    startedAt: new Date(clockMs).toISOString(),
    answeredAt: new Date(clockMs).toISOString(),
    endedAt: null,
    durationS: null,
    outcome: null,
    transferReason: null,
    menuSnapshotId: snapshotId,
    sttModel: "@cf/deepgram/flux",
    llmModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ttsModel: "@cf/deepgram/aura-2-en",
    voice: "helena",
    configVersion: "v0.1-phase2",
    latencyP50Ms: null,
    latencyP95Ms: null,
    bargeIns: 0,
    falseBargeIns: 0,
    neuronsUsed: 0,
    estCostMicrousd: 0,
    recordingR2Key: null,
    retentionUntil: null,
    evalConsent: false,
    createdAt: new Date(clockMs).toISOString(),
  });

  const flux = new MockFlux();
  const spokenCalls: Array<{ text: string }> = [];

  const tts: TtsAdapter = {
    name: "mock-tts",
    async speak(text, o) {
      spokenCalls.push({ text });
      const audio = new Uint8Array(640).fill(0x7f);
      o.onAudioChunk?.(audio);
      return {
        audio,
        characters: text.length,
        estimatedNeurons: 5,
        firstAudioMs: 5,
        model: o.model,
        voice: o.voice,
        streamed: true,
      };
    },
  };

  const secret = "test-stream-secret-fup-5678";
  const token = await mintStreamToken(providerCallId, TEST_RESTAURANT.id, secret, 60, clockMs);

  const core = new CallSessionCore(
    { callId, providerCallId, restaurant: TEST_RESTAURANT, callbackHash: "hash_fup" },
    {
      telephony: new TwilioTelephonyAdapter(),
      stt: { name: "mock-flux", async open() { return flux; } },
      llm: opts.llm,
      tts,
      menuSource: { name: "mock-menu", async activeSnapshot() { return { snapshotId, checksum, menu }; } },
      store,
      config: parseRuntimeConfig({}),
      streamTokenSecret: secret,
      fillerDelayMs: 0,
      closeMarkGraceMs: 30,
      nowMs: () => clockMs,
    }
  );

  core.attachSocket({
    send() {},
    close() {},
  });

  await core.handleRawStreamMessage(
    JSON.stringify({
      event: "start",
      streamSid: "MZ_FUP",
      start: { streamSid: "MZ_FUP", callSid: providerCallId, customParameters: { t: token } },
    })
  );
  await core.handleRawStreamMessage(
    JSON.stringify({ event: "mark", streamSid: "MZ_FUP", mark: { name: "greeting:0:end" } })
  );

  return {
    core,
    store,
    menu,
    spokenCalls,
    say: async (text: string) => {
      clockMs += 1000;
      flux.emit({ type: "turnEnd", text, confidence: 0.96, timestampMs: clockMs });
      await core.flushPendingTurns();
      return spokenCalls[spokenCalls.length - 1]?.text ?? "";
    },
  };
}

describe("Follow-up review fixes after bd8ff0f (Fixes 1-7)", () => {
  it("Fix 1: accepts full names, spelled-out letters, small edit distances, and breaks loops after 2 failed attempts while rejecting 'May'", async () => {
    // Full names & first-token matching
    expect(isNameSupportedByCallerSpeech("Andrew", "It's Andrew Smith")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Andrew Smith", "It's Andrew Smith")).toBe(true);
    expect(isNameSupportedByCallerSpeech("andrew", "Andrew Smith")).toBe(true);

    // Spelled-out letters
    expect(isNameSupportedByCallerSpeech("Andrew", "Andrew, A-N-D-R-E-W")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Andrew", "A-N-D-R-E-W")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Andrew", "A N D R E W")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Andrew", "A N D R E W", undefined, true)).toBe(true);

    // Small edit distance (Sara/Sarah, Jon/John)
    expect(isNameSupportedByCallerSpeech("Sarah", "It's Sara")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Sara", "My name is Sarah")).toBe(true);
    expect(isNameSupportedByCallerSpeech("John", "It's Jon")).toBe(true);
    expect(isNameSupportedByCallerSpeech("Jon", "John", undefined, true)).toBe(true);

    // Still rejects invented "May" and modal "May I get a burger"
    expect(isNameSupportedByCallerSpeech("May", "I'd like a burger with fries")).toBe(false);
    expect(isNameSupportedByCallerSpeech("May", "May I get a burger")).toBe(false);
    expect(isNameSupportedByCallerSpeech("May", "no mayo on the burger")).toBe(false);

    // Never loop: after 2 failed attempts in a call, accept the first word the caller said
    const h = await createFollowupHarness({
      llm: {
        name: "noop-llm",
        async respond(_m, _t, o) {
          return { text: "ok", toolCalls: [], model: o.model, usage: { inputTokens: 10, outputTokens: 5 } };
        },
      },
    });
    const tools = h.core.getOrderTools()!;

    // Attempt 1 fails (model mishears Krzysztof as Christopher)
    const r1 = await tools.execute(
      { id: "n1", name: "set_name", arguments: { first_name: "Christopher" } },
      { turnId: 1, callerText: "Krzysztof", askedForName: true }
    );
    expect(r1.ok).toBe(false);

    // Attempt 2 fails (model mishears as Chris)
    const r2 = await tools.execute(
      { id: "n2", name: "set_name", arguments: { first_name: "Chris" } },
      { turnId: 2, callerText: "Krzysztof", askedForName: true }
    );
    expect(r2.ok).toBe(false);

    // Attempt 3: after 2 failed attempts, accepts the first word the caller said ("Krzysztof")
    const r3 = await tools.execute(
      { id: "n3", name: "set_name", arguments: { first_name: "Kris" } },
      { turnId: 3, callerText: "Krzysztof please", askedForName: true }
    );
    expect(r3.ok).toBe(true);
    expect(tools.getCart().customerFirstName).toBe("Krzysztof");

    h.store.close();
  });

  it("Fix 2: keeps pending burger when side is pending across notes, drinks, and side choice; only clears on explicit rejection", async () => {
    let step = 0;
    const h = await createFollowupHarness({
      llm: {
        name: "pending-side-keep-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "p1", name: "add_item", arguments: { item: "Double Smash Burger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            // Caller adds note "no onions on the burger" while side is pending -> still keeps pending burger with note
            return {
              text: "",
              toolCalls: [
                {
                  id: "p2",
                  name: "add_item",
                  arguments: { item: "Double Smash Burger", note: "no onions" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          if (step === 3) {
            // Caller asks to add a drink while burger side is still pending -> adds drink AND keeps burger pending!
            return {
              text: "",
              toolCalls: [
                {
                  id: "p3",
                  name: "add_item",
                  arguments: { item: "Fresh-Squeezed House Lemonade", size: "Large" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          // Caller finally picks "onion rings" -> resolves the burger's side with note preserved!
          return {
            text: "",
            toolCalls: [{ id: "p4", name: "add_item", arguments: { item: "Crispy Onion Rings" } }],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 16 },
          };
        },
      },
    });

    await h.say("I'll take a Double Smash Burger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");

    // 1. Note ("no onions on the burger") must NOT clear the pending burger
    await h.say("No onions on the burger.");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toBe("no onions");

    // 2. Drink request ("also add a large lemonade") must be added alongside AND keep the pending burger
    const drinkReply = await h.say("Also add a large lemonade.");
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(1);
    expect(h.core.getOrderTools()!.getCart().items[0]!.nameCopy).toBe("Fresh-Squeezed House Lemonade");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.itemName).toBe("Double Smash Burger");
    expect(drinkReply.toLowerCase()).toContain("side");

    // 3. Picking "onion rings" attaches Crispy Onion Rings to the Double Smash Burger alongside the drink
    await h.say("Onion rings.");
    const items = h.core.getOrderTools()!.getCart().items;
    expect(items).toHaveLength(2);
    const burger = items.find((i) => i.nameCopy === "Double Smash Burger")!;
    expect(burger.modifiers.map((m) => m.nameCopy)).toEqual(["Crispy Onion Rings"]);
    expect(burger.note).toBe("no onions");
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();

    h.store.close();
  });

  it("Fix 3: merely listed items do NOT pass UNMENTIONED_ITEM unless named or affirmed, while single offered item + yes still passes", async () => {
    let step = 0;
    let sawUnmentionedError = false;
    const h = await createFollowupHarness({
      llm: {
        name: "listed-guard-llm",
        async respond(msgs, _tools, o) {
          const lastMsg = msgs[msgs.length - 1];
          if (
            lastMsg?.role === "tool" &&
            typeof lastMsg.content === "string" &&
            lastMsg.content.includes("UNMENTIONED_ITEM")
          ) {
            sawUnmentionedError = true;
            return {
              text: "We have Fresh-Squeezed House Lemonade, Iced Tea, and sodas.",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          step++;
          if (step === 1) {
            // Caller asks about drinks after burgers were listed; rogue model tries to add a listed burger!
            return {
              text: "",
              toolCalls: [{ id: "g1", name: "add_item", arguments: { item: "Cedar Classic Cheeseburger" } }],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 2) {
            // Caller says "I'll take the BBQ one" -> distinctive token "BBQ" matches Smokehouse BBQ Bacon Burger!
            return {
              text: "",
              toolCalls: [
                {
                  id: "g2",
                  name: "add_item",
                  arguments: { item: "Smokehouse BBQ Bacon Burger" },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          if (step === 3) {
            // Agent makes a single-item offer
            return {
              text: "We have a Smoky BBQ Chicken Pizza, would you like to try that?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          // Caller says "Yes" to the single-item offer -> allowed!
          return {
            text: "",
            toolCalls: [
              { id: "g3", name: "add_item", arguments: { item: "Smoky BBQ Chicken Pizza", size: "Small" } },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 20 },
          };
        },
      },
    });

    // Assistant lists burgers on generic request
    const listReply = await h.say("I want to order a burger.");
    expect(listReply).toContain("Cedar Classic Cheeseburger");

    // Caller asks a different question without picking any burger -> rogue add_item MUST be blocked
    const blockedReply = await h.say("Actually, what drinks do you have?");
    expect(sawUnmentionedError).toBe(true);
    expect(h.core.getOrderTools()!.getCart().items).toHaveLength(0);
    expect(h.core.getOrderTools()!.getPendingItemSelection()).toBeNull();
    expect(blockedReply.toLowerCase()).not.toContain("cedar classic cheeseburger");

    // Caller references "the BBQ one" -> allowed!
    const bbqReply = await h.say("I'll take the BBQ one.");
    expect(bbqReply).toContain("Smokehouse BBQ Bacon Burger");
    h.core.getOrderTools()!.clearPendingItemSelection();

    // Single-item offer + "Yes" -> still allowed (Fix 2f)
    await h.say("What pizza do you recommend?");
    const acceptReply = await h.say("Yes.");
    expect(acceptReply).toContain("Smoky BBQ Chicken Pizza");
    expect(h.core.getOrderTools()!.getCart().items.some((i) => i.nameCopy === "Smoky BBQ Chicken Pizza")).toBe(true);

    h.store.close();
  });

  it("Fix 4: change_item strips guessed modifiers/notes and both add_item and change_item narrow evidence to the current item's turns", async () => {
    let step = 0;
    const h = await createFollowupHarness({
      llm: {
        name: "narrow-window-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            // Turn 1: Caller orders Cedar Classic Cheeseburger medium rare, fries, no onions
            return {
              text: "",
              toolCalls: [
                {
                  id: "w1",
                  name: "add_item",
                  arguments: {
                    item: "Cedar Classic Cheeseburger",
                    modifiers: ["Medium Rare", "Sea Salt Fries"],
                    note: "no onions",
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 24 },
            };
          }
          if (step === 2) {
            // Turn 2: Caller asks ONLY for a Mushroom Swiss Burger; model leaks Turn 1's "Medium Rare" & "no onions"!
            return {
              text: "",
              toolCalls: [
                {
                  id: "w2",
                  name: "add_item",
                  arguments: {
                    item: "Mushroom Swiss Burger",
                    modifiers: ["Medium Rare"],
                    note: "no onions",
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 24 },
            };
          }
          if (step === 3) {
            // Turn 3: Add Double Smash Burger with Sea Salt Fries
            return {
              text: "",
              toolCalls: [
                {
                  id: "w3",
                  name: "add_item",
                  arguments: {
                    item: "Double Smash Burger",
                    modifiers: ["Sea Salt Fries"],
                  },
                },
              ],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 20 },
            };
          }
          // Turn 4: Caller says ONLY "Switch the Double Smash Burger side to sweet potato fries";
          // model hallucinates Turn 1's "no onions" note and "Medium Rare" on change_item!
          return {
            text: "",
            toolCalls: [
              {
                id: "w4",
                name: "change_item",
                arguments: {
                  match_item: "Double Smash Burger",
                  modifiers: ["Sweet Potato Fries"],
                  note: "no onions",
                },
              },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 24 },
          };
        },
      },
    });

    // Turn 1: legitimately has Medium Rare + Sea Salt Fries + no onions
    await h.say("Cedar Classic Cheeseburger medium rare with sea salt fries, no onions.");
    expect(h.core.getOrderTools()!.getCart().items[0]!.note).toBe("no onions");

    // Turn 2: Mushroom Swiss Burger MUST NOT inherit Turn 1's "Medium Rare" or "no onions"!
    const r2 = await h.say("Also let me get a Mushroom Swiss Burger.");
    expect(r2.toLowerCase()).toContain("cooked");
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.modifiersSoFar).toEqual([]);
    expect(h.core.getOrderTools()!.getPendingItemSelection()?.note).toBeNull();
    h.core.getOrderTools()!.clearPendingItemSelection();

    // Turn 3: Add Double Smash Burger with fries
    await h.say("Actually give me a Double Smash Burger with sea salt fries.");

    // Turn 4: change_item switches side to Sweet Potato Fries and strips leaked "no onions" note
    const r4 = await h.say("Switch the Double Smash Burger side to sweet potato fries.");
    expect(r4).toContain("Sweet Potato Fries");
    const smash = h.core.getOrderTools()!.getCart().items.find((i) => i.nameCopy === "Double Smash Burger")!;
    expect(smash.modifiers.map((m) => m.nameCopy)).toEqual(["Sweet Potato Fries"]);
    expect(smash.note).toBeNull();

    h.store.close();
  });

  it("Fix 5: offered-category listing says 'A few favorites' and offers the rest for large categories, and lists all items for small categories", async () => {
    let step = 0;
    const h = await createFollowupHarness({
      llm: {
        name: "category-list-llm",
        async respond(_msgs, _tools, o) {
          step++;
          if (step === 1) {
            return {
              text: "Can I interest you in one of our other burgers?",
              toolCalls: [],
              model: o.model,
              usage: { inputTokens: 200, outputTokens: 16 },
            };
          }
          return { text: "Unexpected LLM call", toolCalls: [], model: o.model, usage: { inputTokens: 10, outputTokens: 5 } };
        },
      },
    });

    await h.say("Do you have an elk burger?");
    const firstList = await h.say("Yes. Please.");
    expect(firstList.toLowerCase()).toContain("few favorites");
    expect(firstList.toLowerCase()).toContain("want to hear the rest");
    expect(firstList).toContain("Cedar Classic Cheeseburger");

    // Asking to hear the rest lists the remaining 4 burgers
    const restList = await h.say("Yes, I'd love to hear the rest.");
    expect(restList).toContain("Spicy Jalapeno Pepper Jack Burger");
    expect(restList).toContain("Mediterranean Spiced Lamb Burger");
    expect(step).toBe(1);

    h.store.close();

    // Small category (<= 4 items): lists ALL available items without claiming there are more
    const smallMenu = await loadTestMenu();
    smallMenu.items = smallMenu.items.filter(
      (i) =>
        i.categoryId !== "cat-burgers" ||
        ["item-classic-burger", "item-smash-burger", "item-bbq-bacon-burger"].includes(i.id)
    );
    const hSmall = await createFollowupHarness({
      menuOverride: smallMenu,
      llm: {
        name: "small-cat-llm",
        async respond(_m, _t, o) {
          return {
            text: "Can I interest you in one of our other burgers?",
            toolCalls: [],
            model: o.model,
            usage: { inputTokens: 100, outputTokens: 10 },
          };
        },
      },
    });
    await hSmall.say("Do you have an elk burger?");
    const allThree = await hSmall.say("Yes, please.");
    expect(allThree).toContain("Cedar Classic Cheeseburger");
    expect(allThree).toContain("Double Smash Burger");
    expect(allThree).toContain("Smokehouse BBQ Bacon Burger");
    expect(allThree.toLowerCase()).not.toContain("want to hear the rest");

    hSmall.store.close();
  });

  it("Fix 6: joke replies vary across 3 different jokes in both normal and post-confirm paths", async () => {
    const h = await createFollowupHarness({
      llm: {
        name: "joke-llm",
        async respond(_msgs: LlmMessage[], _tools, o) {
          return {
            text: "",
            toolCalls: [
              { id: "j1", name: "add_item", arguments: { item: "Margherita Pizza", size: "Small" } },
              { id: "j2", name: "set_name", arguments: { first_name: "Sam" } },
              { id: "j3", name: "read_back", arguments: {} },
            ],
            model: o.model,
            usage: { inputTokens: 200, outputTokens: 24 },
          };
        },
      },
    });

    // Normal path: 3 varied jokes
    const j1 = await h.say("Tell me a joke.");
    const j2 = await h.say("Tell me another joke!");
    const j3 = await h.say("Got a joke?");
    expect(new Set([j1, j2, j3]).size).toBe(3);

    // Confirm an order, then ask for 3 jokes on the post-confirm path
    await h.say("Small margherita pizza for Sam.");
    await h.say("Yes.");
    expect(h.core.getConfirmedOrder()?.status).toBe("submitted");

    const pj1 = await h.say("Tell me a joke.");
    const pj2 = await h.say("Got a joke?");
    const pj3 = await h.say("Make me laugh!");
    expect(new Set([pj1, pj2, pj3]).size).toBe(3);

    h.store.close();
  });

  it("Fix 7: .gitleaks.toml preserves default extension, custom rules, and existing allowlist while allowlisting only the synthetic req-turn2-pizza fixture", async () => {
    const toml = await readFile(resolve(process.cwd(), ".gitleaks.toml"), "utf8");
    expect(toml).toContain("useDefault = true");
    expect(toml).toContain('id = "twilio-account-sid"');
    expect(toml).toContain('id = "twilio-api-key-sid"');
    expect(toml).toContain('id = "cloudflare-api-token"');
    expect(toml).toContain("docs/phoneAway_Architecture_v0\\.1\\.txt");
    expect(toml).toContain("\\.dev\\.vars\\.example");
    expect(toml).toContain("'''req-turn2-pizza'''");
    // Does not broadly allowlist all tests/
    expect(toml).not.toMatch(/tests\/\.\*/);
  });
});
