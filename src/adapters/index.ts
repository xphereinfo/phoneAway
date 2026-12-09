export * from "./telephony.js";
export * from "./stt.js";
export * from "./llm.js";
export * from "./tts.js";
export * from "./ordering-engine.js";
export * from "./menu-source.js";
export * from "./order-sink.js";

import type { TelephonyAdapter } from "./telephony.js";
import type { SttAdapter } from "./stt.js";
import type { LlmAdapter } from "./llm.js";
import type { TtsAdapter } from "./tts.js";
import type { MenuSourceAdapter } from "./menu-source.js";
import type { OrderingEngineAdapter } from "./ordering-engine.js";
import type { OrderSinkAdapter } from "./order-sink.js";

export interface VoicePipelineAdapters {
  telephony: TelephonyAdapter;
  stt: SttAdapter;
  llm: LlmAdapter;
  tts: TtsAdapter;
  menuSource: MenuSourceAdapter;
  orderingEngine?: OrderingEngineAdapter;
  orderSink?: OrderSinkAdapter;
}
