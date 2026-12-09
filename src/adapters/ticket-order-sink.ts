import type { OrderSinkAdapter, OrderSinkSubmission } from "./order-sink.js";
import type { CallStore } from "../storage/call-store.js";
import type { ConfirmedOrder } from "../types/domain.js";

/**
 * Test-phase order sink adapter (PA-008, Section 6.1 & 6.2).
 * Marks confirmed orders as `submitted` in phoneAway storage so reviewers can inspect
 * them in the printable ticket view. Later swapped for Tap Away's `place_order` API
 * behind the same `OrderSinkAdapter` interface.
 */
export class TicketOrderSinkAdapter implements OrderSinkAdapter {
  readonly name = "phoneaway-ticket-sink";

  constructor(private readonly store: CallStore) {}

  async submit(order: ConfirmedOrder): Promise<OrderSinkSubmission> {
    const submittedAt = new Date().toISOString();
    const dateStamp = submittedAt.slice(0, 10).replace(/-/g, "");
    const externalRef = `TICKET-${dateStamp}-${String(order.orderNumber).padStart(3, "0")}`;

    await this.store.markOrderSubmitted(order.id, order.restaurantId, externalRef, submittedAt);

    return {
      externalRef,
      submittedAt,
    };
  }
}
