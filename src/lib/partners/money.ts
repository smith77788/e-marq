/** Partner money: integer minor units, always shown in their own currency. */

export function formatCents(cents: number, currency: string): string {
  return new Intl.NumberFormat("uk-UA", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

/** "1 234,50" → 123450. Null when the text is not a positive amount. */
export function parseAmountToCents(text: string): number | null {
  const match = /^(\d{1,9})(?:[.,](\d{1,2}))?$/.exec(text.replace(/\s/g, ""));
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents > 0 ? cents : null;
}

export function normalizeIban(value: string): string {
  return value.replace(/\s/g, "").toUpperCase();
}

/** ISO 13616 checksum. The database repeats this check. */
export function isValidIban(value: string): boolean {
  const iban = normalizeIban(value);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  if (iban.startsWith("UA") && iban.length !== 29) return false;
  let remainder = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const digits = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder === 1;
}

const ERRORS: Record<string, string> = {
  partner_already_registered: "Ви вже зареєстровані як партнер.",
  partner_suspended: "Партнерський акаунт призупинено. Зверніться до підтримки MARQ.",
  insufficient_balance: "На балансі недостатньо коштів для цієї суми.",
  invalid_amount: "Вкажіть суму, більшу за нуль.",
  invalid_iban: "IBAN містить помилку. Перевірте номер рахунку.",
  invalid_payout_transition: "Статус заявки вже змінився. Оновіть сторінку.",
  rejection_reason_required: "Вкажіть причину відмови.",
  payment_reference_required: "Вкажіть номер платіжного доручення.",
  referral_code_invalid: "Посилання недійсне або вимкнене.",
  referral_self: "Не можна запросити власний магазин.",
  referral_demo: "Демо-магазин підключити не можна.",
  referral_already_paid: "Магазин уже оплачував MARQ, тому змінити того, хто запросив, не можна.",
  referral_already_claimed: "Магазин уже підключено за іншим запрошенням.",
  forbidden: "Це може зробити лише власник.",
};

export function partnerErrorText(err: unknown): string {
  const message =
    typeof err === "object" && err !== null && "message" in err ? String(err.message) : "";
  return ERRORS[message] ?? (message || "Щось пішло не так. Спробуйте ще раз.");
}

export const PARTNER_KINDS = {
  agency: "Маркетингове агентство",
  media_buyer: "Таргетолог",
  integrator: "Інтегратор CRM або платформи",
} as const;

export function partnerKindLabel(kind: string | null): string {
  return kind && kind in PARTNER_KINDS
    ? PARTNER_KINDS[kind as keyof typeof PARTNER_KINDS]
    : "Партнер";
}

export const PAYOUT_STATUS: Record<string, string> = {
  requested: "На розгляді",
  approved: "Схвалено, очікує переказу",
  paid: "Виплачено",
  rejected: "Відхилено",
  cancelled: "Скасовано",
};
