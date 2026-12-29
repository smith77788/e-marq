/** Nova Poshta API calls made by the server. The key never leaves it. */
const NP_URL = "https://api.novaposhta.ua/v2.0/json/";

export type NovaPoshtaResponse = { success: boolean; data: unknown[]; errors?: string[] };

export async function callNovaPoshta(
  apiKey: string,
  model: string,
  method: string,
  props: Record<string, unknown>,
): Promise<NovaPoshtaResponse> {
  const res = await fetch(NP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKey,
      modelName: model,
      calledMethod: method,
      methodProperties: props,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`NP HTTP ${res.status}`);
  return (await res.json()) as NovaPoshtaResponse;
}

function apiKey(): string {
  const key = process.env.NOVA_POSHTA_API_KEY;
  if (!key) throw new Error("nova_poshta_not_configured");
  return key;
}

function text(row: unknown, field: string): string {
  const value = (row as Record<string, unknown> | null)?.[field];
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

async function rows(model: string, method: string, props: Record<string, unknown>) {
  const json = await callNovaPoshta(apiKey(), model, method, props);
  if (!json.success) throw new Error(json.errors?.[0] ?? "nova_poshta_error");
  return json.data ?? [];
}

export async function findCities(query: string): Promise<{ ref: string; name: string }[]> {
  const data = await rows("Address", "searchSettlements", { CityName: query, Limit: 5 });
  const list = (data[0] as { Addresses?: unknown[] } | undefined)?.Addresses ?? [];
  return list
    .map((a) => ({
      ref: text(a, "DeliveryCity") || text(a, "Ref"),
      name: text(a, "Present") || text(a, "MainDescription"),
    }))
    .filter((c) => c.ref);
}

export async function findWarehouses(cityRef: string, query?: string) {
  const data = await rows("Address", "getWarehouses", {
    CityRef: cityRef,
    Limit: 20,
    ...(query ? { FindByString: query } : {}),
  });
  return data
    .map((w) => ({
      ref: text(w, "Ref"),
      number: text(w, "Number"),
      description: text(w, "Description"),
    }))
    .filter((w) => w.ref);
}

/** Date in Kyiv, `days` from `from`, as YYYY-MM-DD. */
export function kyivDate(from: Date, days: number): string {
  const shifted = new Date(from.getTime() + days * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(shifted);
}

/** Nova Poshta's own estimate of the arrival date, or null when it gives none. */
export async function estimateDeliveryDate(
  senderCityRef: string,
  recipientCityRef: string,
  shipDate: string,
): Promise<string | null> {
  const data = await rows("InternetDocument", "getDocumentDeliveryDate", {
    CitySender: senderCityRef,
    CityRecipient: recipientCityRef,
    ServiceType: "WarehouseWarehouse",
    DateTime: shipDate.split("-").reverse().join("."),
  });
  const date = (data[0] as { DeliveryDate?: unknown } | undefined)?.DeliveryDate;
  return /^\d{4}-\d{2}-\d{2}/.exec(text(date, "date"))?.[0] ?? null;
}
