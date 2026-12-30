/**
 * Core domain types mirroring Section 13 (Data model) and Section 9 (Order capture rules).
 * All money values are integer cents; all timestamps are UTC ISO-8601 strings.
 */

export type RestaurantStatus = "test" | "active" | "paused" | "offboarded";
export type TelephonyProvider = "twilio" | "telnyx" | "sip";
export type PhoneNumberMode = "test" | "forwarded" | "ported" | "native";
export type PhoneRoutingMode = "direct" | "picker";
export type CallOutcome = "order" | "question" | "transfer" | "abandoned" | "error" | "closed";
export type OrderStatus = "draft" | "confirmed" | "cancelled" | "submitted" | "failed";

export interface DailyHoursWindow {
  /** 24h local time "HH:MM", e.g. "11:00" */
  open: string;
  /** 24h local time "HH:MM", e.g. "21:30" */
  close: string;
  /** Minutes before close after which only scheduled orders are taken */
  lastOrderCutoffMinutes?: number;
}

export type DayOfWeek = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

export type WeeklyHours = Record<DayOfWeek, DailyHoursWindow[]>;

export interface Restaurant {
  id: string;
  name: string;
  status: RestaurantStatus;
  timezone: string;
  taxRateBps: number;
  prepMinutes: number;
  hours: WeeklyHours;
  holidayHours: Record<string, DailyHoursWindow[]> | null;
  transferE164: string | null;
  maxOrderCents: number;
  tapawayTenantId: string | null;
  tapawayLocationId: string | null;
  createdAt: string;
}

export interface PhoneNumberMapping {
  id: string;
  restaurantId: string;
  e164: string;
  provider: TelephonyProvider;
  providerSid: string | null;
  mode: PhoneNumberMode;
  publishedE164: string | null;
  activeFrom: string;
  activeTo: string | null;
  routingMode?: PhoneRoutingMode;
  pickerGroupId?: string | null;
}

export interface PickerOption {
  id: string;
  pickerGroupId: string;
  restaurantId: string;
  digit: string;
  spokenName: string;
  aliases: string[];
  sortOrder: number;
}

export interface PickerGroup {
  id: string;
  name: string;
  options: PickerOption[];
}

export interface CallTurnRecord {
  id: string;
  callId: string;
  restaurantId: string;
  seq: number;
  speaker: "caller" | "agent";
  textRedacted: string;
  startedMs: number;
  endedMs: number | null;
  eotConfidence: number | null;
  eagerUsed: boolean;
  interrupted: boolean;
  heardUntilMs: number | null;
  responseLatencyMs: number | null;
  toolCalls: unknown[] | null;
  createdAt: string;
}

export interface CallTurnReviewRecord {
  callId: string;
  turnId: string;
  restaurantId: string;
  actedDifferently: string | null;
  placeToImprove: string | null;
  updatedAt: string;
}

export interface CallRecord {
  id: string;
  restaurantId: string;
  phoneNumberId: string;
  provider: TelephonyProvider;
  providerCallId: string;
  fromHash: string;
  fromMasked: string;
  forwardedFromMasked: string | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationS: number | null;
  outcome: CallOutcome | null;
  transferReason: string | null;
  menuSnapshotId: string | null;
  sttModel: string;
  llmModel: string;
  ttsModel: string;
  voice: string;
  configVersion: string;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  bargeIns: number;
  falseBargeIns: number;
  neuronsUsed: number;
  estCostMicrousd: number;
  recordingR2Key: string | null;
  retentionUntil: string | null;
  evalConsent: boolean;
  createdAt: string;
}

export interface CartItemModifier {
  modifierGroupId: string;
  modifierOptionId: string;
  nameCopy: string;
  priceCents: number;
}

export interface CartItem {
  lineId: string;
  itemRef: string;
  nameCopy: string;
  sizeId: string | null;
  sizeCopy: string | null;
  qty: number;
  unitPriceCents: number;
  modifiers: CartItemModifier[];
  note: string | null;
}

export interface Cart {
  restaurantId: string;
  menuSnapshotId: string;
  items: CartItem[];
  customerFirstName: string | null;
  pickupAt: string | null;
  isScheduled: boolean;
}

export interface OrderQuote {
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  itemCount: number;
}

export interface ConfirmedOrder {
  id: string;
  restaurantId: string;
  callId: string;
  orderNumber: number;
  status: OrderStatus;
  idempotencyKey: string;
  customerFirstName: string;
  callbackHash: string | null;
  pickupAt: string;
  isScheduled: boolean;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  payment: "pay_at_pickup";
  menuSnapshotId: string;
  readbackConfirmedAt: string;
  externalRef: string | null;
  items: CartItem[];
  createdAt: string;
}
