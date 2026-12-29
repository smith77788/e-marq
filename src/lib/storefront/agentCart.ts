/** Cart that a buyer's AI assistant passes in a link, and the discount code that comes with it. */
export type AgentCartItem = { productId: string; quantity: number };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Reads `items=<product id>:<quantity>,...`. Malformed entries are dropped. */
export function parseAgentItems(value: string | undefined): AgentCartItem[] {
  const byProduct = new Map<string, number>();
  for (const part of (value ?? "").split(",").slice(0, 20)) {
    const [id, qty] = part.split(":");
    const quantity = Number(qty);
    if (UUID.test(id) && Number.isInteger(quantity) && quantity >= 1 && quantity <= 10) {
      byProduct.set(id.toLowerCase(), quantity);
    }
  }
  return [...byProduct].map(([productId, quantity]) => ({ productId, quantity }));
}

export function parsePromo(value: string | undefined): string | undefined {
  return value && /^[A-Za-z0-9_-]{1,40}$/.test(value) ? value.toUpperCase() : undefined;
}

const key = (tenantId: string) => `marq_agent_promo_${tenantId}`;

export function savePendingPromo(tenantId: string, code: string): void {
  try {
    window.sessionStorage.setItem(key(tenantId), code);
  } catch {
    // Storage may be blocked. The buyer can still type the code shown on the page.
  }
}

/** Returns the saved code once. */
export function takePendingPromo(tenantId: string): string | null {
  try {
    const code = window.sessionStorage.getItem(key(tenantId));
    window.sessionStorage.removeItem(key(tenantId));
    return code;
  } catch {
    return null;
  }
}

export function formatPrice(cents: number, currency: string): string {
  return new Intl.NumberFormat("uk-UA", { style: "currency", currency }).format(cents / 100);
}
