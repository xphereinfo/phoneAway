import { DRAFT_ORDER_NUMBER_BASE } from "../storage/call-store.js";
import type { ConfirmedOrder, Restaurant } from "../types/domain.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatMoneyUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function isUnnumberedDraft(order: Pick<ConfirmedOrder, "status" | "orderNumber">): boolean {
  return order.status === "draft" || order.orderNumber >= DRAFT_ORDER_NUMBER_BASE;
}

function ticketHeading(order: Pick<ConfirmedOrder, "status" | "orderNumber">): string {
  return isUnnumberedDraft(order) ? "Draft" : `Ticket #${order.orderNumber}`;
}

function ticketListLabel(order: Pick<ConfirmedOrder, "status" | "orderNumber">): string {
  return isUnnumberedDraft(order) ? "Draft" : `#${order.orderNumber}`;
}

/**
 * Renders a printable HTML kitchen/reviewer ticket for a confirmed or draft order (PA-008, Section 6.1).
 * Shows SCHEDULED PICKUP prominently when `isScheduled === true` (D7, Section 9),
 * exact integer-cent prices, modifiers, kitchen/allergy notes, and PAY AT PICKUP.
 */
export function renderOrderTicketHtml(
  order: ConfirmedOrder,
  restaurant: Pick<Restaurant, "name" | "timezone">
): string {
  const scheduledBadge = order.isScheduled
    ? `<div class="badge scheduled">SCHEDULED PICKUP</div>`
    : `<div class="badge immediate">ASAP PICKUP</div>`;

  const itemsHtml = order.items
    .map((item) => {
      const unitWithMods =
        item.unitPriceCents + item.modifiers.reduce((s, m) => s + m.priceCents, 0);
      const lineTotal = unitWithMods * item.qty;
      const sizeStr = item.sizeCopy ? ` (${escapeHtml(item.sizeCopy)})` : "";
      const modsHtml =
        item.modifiers.length > 0
          ? `<ul class="mods">${item.modifiers
              .map(
                (m) =>
                  `<li>+ ${escapeHtml(m.nameCopy)}${m.priceCents > 0 ? ` (${formatMoneyUsd(m.priceCents)})` : ""}</li>`
              )
              .join("")}</ul>`
          : "";
      const noteHtml = item.note
        ? `<div class="note">NOTE: ${escapeHtml(item.note)}</div>`
        : "";
      return `
        <div class="item">
          <div class="item-row">
            <strong>${item.qty}x ${escapeHtml(item.nameCopy)}${sizeStr}</strong>
            <span>${formatMoneyUsd(lineTotal)}</span>
          </div>
          ${modsHtml}
          ${noteHtml}
        </div>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(ticketHeading(order))} — ${escapeHtml(restaurant.name)}</title>
  <style>
    body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; max-width: 440px; margin: 24px auto; padding: 16px; color: #111; }
    .ticket { border: 2px solid #111; padding: 16px; }
    h1 { font-size: 18px; margin: 0 0 6px; }
    .meta { font-size: 13px; margin-bottom: 12px; color: #333; }
    .badge { display: inline-block; padding: 3px 8px; font-weight: bold; font-size: 12px; margin-bottom: 10px; border: 1px solid #111; }
    .scheduled { background: #fef08a; }
    .immediate { background: #dcfce7; }
    .item { border-top: 1px dashed #666; padding: 8px 0; }
    .item-row { display: flex; justify-content: space-between; gap: 8px; }
    .mods { margin: 4px 0 0 16px; padding: 0; list-style: none; font-size: 13px; }
    .note { margin-top: 4px; font-weight: bold; font-size: 13px; background: #fee2e2; padding: 3px 6px; }
    .totals { border-top: 2px solid #111; margin-top: 10px; padding-top: 8px; font-size: 14px; }
    .totals div { display: flex; justify-content: space-between; margin: 2px 0; }
    .totals .grand { font-weight: bold; font-size: 16px; margin-top: 6px; }
    .footer { border-top: 1px dashed #666; margin-top: 12px; padding-top: 8px; font-size: 12px; color: #444; }
  </style>
</head>
<body>
  <div class="ticket">
    <h1>${escapeHtml(restaurant.name)} — ${escapeHtml(ticketHeading(order))}</h1>
    ${scheduledBadge}
    <div class="meta">
      <div><strong>Status:</strong> ${escapeHtml(order.status.toUpperCase())}</div>
      <div><strong>Customer:</strong> ${escapeHtml(order.customerFirstName)}</div>
      <div><strong>Pickup (UTC):</strong> ${escapeHtml(order.pickupAt)}</div>
      <div><strong>Payment:</strong> PAY AT PICKUP</div>
      ${order.externalRef ? `<div><strong>Ref:</strong> ${escapeHtml(order.externalRef)}</div>` : ""}
    </div>
    ${itemsHtml}
    <div class="totals">
      <div><span>Subtotal</span><span>${formatMoneyUsd(order.subtotalCents)}</span></div>
      <div><span>Tax</span><span>${formatMoneyUsd(order.taxCents)}</span></div>
      <div class="grand"><span>Total (Pay at Pickup)</span><span>${formatMoneyUsd(order.totalCents)}</span></div>
    </div>
    <div class="footer">
      <div>Order ID: ${escapeHtml(order.id)}</div>
      <div>Menu Snapshot: ${escapeHtml(order.menuSnapshotId)}</div>
      <div>Read-back Confirmed: ${escapeHtml(order.readbackConfirmedAt || "not confirmed")}</div>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Renders a paginated reviewer list of tickets for a restaurant (Section 13: lists always paginated).
 */
export function renderTicketListHtml(
  orders: ConfirmedOrder[],
  restaurant: Pick<Restaurant, "id" | "name">,
  pagination: { limit: number; offset: number }
): string {
  const rows =
    orders.length === 0
      ? `<p>No orders found for this restaurant.</p>`
      : `<table>
          <thead><tr><th>#</th><th>Status</th><th>Customer</th><th>Type</th><th>Total</th><th>Created (UTC)</th></tr></thead>
          <tbody>
            ${orders
              .map(
                (o) =>
                  `<tr>
                    <td><a href="/tickets/${encodeURIComponent(o.id)}?restaurantId=${encodeURIComponent(restaurant.id)}">${escapeHtml(ticketListLabel(o))}</a></td>
                    <td>${escapeHtml(o.status)}</td>
                    <td>${escapeHtml(o.customerFirstName)}</td>
                    <td>${o.isScheduled ? "SCHEDULED" : "ASAP"}</td>
                    <td>${formatMoneyUsd(o.totalCents)}</td>
                    <td>${escapeHtml(o.createdAt)}</td>
                  </tr>`
              )
              .join("")}
          </tbody>
        </table>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Tickets — ${escapeHtml(restaurant.name)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 24px auto; padding: 16px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { border-bottom: 1px solid #ddd; text-align: left; padding: 8px; }
  </style>
</head>
<body>
  <h1>${escapeHtml(restaurant.name)} — Reviewer Tickets</h1>
  <p>Showing up to ${pagination.limit} orders (offset ${pagination.offset}).</p>
  ${rows}
</body>
</html>`;
}

/**
 * Renders the browser login form at `/tickets/login` for reviewer ticket access.
 */
export function renderTicketLoginHtml(options: { error?: string; next?: string } = {}): string {
  const errorBlock = options.error
    ? `<p class="error" role="alert">${escapeHtml(options.error)}</p>`
    : "";
  const nextInput = options.next
    ? `<input type="hidden" name="next" value="${escapeHtml(options.next)}" />`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>phoneAway Reviewer Login</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 380px; margin: 64px auto; padding: 16px; color: #111; }
    form { border: 1px solid #ccc; border-radius: 6px; padding: 20px; }
    h1 { font-size: 18px; margin: 0 0 12px; }
    label { display: block; font-size: 13px; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 8px; margin-bottom: 12px; }
    button { padding: 8px 14px; font-weight: 600; cursor: pointer; }
    .error { color: #b91c1c; font-size: 13px; margin: 0 0 12px; }
  </style>
</head>
<body>
  <form method="POST" action="/tickets/login">
    <h1>phoneAway Tickets Login</h1>
    ${errorBlock}
    ${nextInput}
    <label for="token">Admin Token</label>
    <input id="token" name="token" type="password" autocomplete="current-password" required />
    <button type="submit">Sign In</button>
  </form>
</body>
</html>`;
}
