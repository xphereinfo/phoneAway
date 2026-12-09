import type { ConfirmedOrder } from "../types/domain.js";

/**
 * Order sink adapter boundary (Section 6.2, Table 10 & PA-008).
 * Today: writes to phoneAway ticket store for reviewer inspection.
 * Later: submits to the Tap Away order API with `source: "phone"`.
 */
export interface OrderSinkSubmission {
  externalRef: string;
  submittedAt: string; // UTC ISO-8601
}

export interface OrderSinkAdapter {
  readonly name: string;
  submit(order: ConfirmedOrder): Promise<OrderSinkSubmission>;
}
