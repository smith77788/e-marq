/** Ukrainian labels and input parsing shared by the owner and admin screens. */
import type { Criterion, ValuationResult } from "./types";

export const CRITERION_LABEL: Record<Criterion["key"], string> = {
  retention: "Повторні покупки за 180 днів",
  marketing: "Охоплено розсилками за 90 днів",
  traffic: "Трафік за 90 днів",
  uplift: "Прогноз прибутку за 60 днів",
};

export const GAP_LABEL: Record<ValuationResult["gaps"][number], string> = {
  history_under_12_months: "менше 12 місяців історії продажів",
  no_sales: "немає оплачених продажів у цій валюті за 12 місяців",
  mixed_currencies: "продажі в різних валютах",
  product_costs_missing: "собівартість відома менш ніж для 80% продажів",
  discount_rate_missing: "для цієї валюти треба вказати ставку дисконтування",
};

export const OFFER_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Чернетка",
  LEGAL_APPROVED: "Перевірено юристом",
  SIGNED: "Підписано",
  DECLINED: "Відхилено",
  WITHDRAWN: "Відкликано",
};

const ERROR_TEXT: Record<string, string> = {
  only_owner_can_decide: "Дати або відкликати згоду може лише власник магазину",
  only_owner_can_hand_over: "Передати керування може лише власник магазину",
  no_signed_deal: "Немає підписаної угоди",
  valuation_consent_required: "Власник не дав згоди на оцінку",
  valuation_insufficient_data: "Недостатньо даних для оцінки",
  valuation_outdated: "Оцінці понад 30 днів. Оцініть магазин ще раз",
  no_positive_value: "Оцінка не дає додатної вартості, ціну викупу запропонувати неможливо",
  note_required: "Заповніть поле",
  forbidden: "Немає доступу",
};

export function acquisitionError(e: unknown): string {
  const message =
    typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e);
  const key = Object.keys(ERROR_TEXT).find((k) => message.includes(k));
  return key ? ERROR_TEXT[key] : message;
}

export function stopReasonLabel(reason: string): string {
  return reason === "three_failures_in_24h"
    ? "Зупинено автоматично: три дії за добу завершилися помилкою."
    : `Причина зупинки: ${reason}`;
}

/** "12 500,50" -> 1250050. null when it is not an amount. */
export function parseMoneyToCents(raw: string, opts: { negative?: boolean } = {}): number | null {
  const s = raw.replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (!/^-?\d{1,12}(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents < 0 && !opts.negative ? null : cents;
}
