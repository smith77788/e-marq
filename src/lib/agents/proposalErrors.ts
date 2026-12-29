/** Людські пояснення кодів, які повертають /api/proposals/act та база. */
const MESSAGES: Record<string, string> = {
  unauthorized: "Сесія завершилася. Увійдіть ще раз.",
  forbidden: "Вирішувати може лише власник або адміністратор магазину.",
  proposal_not_found: "Пропозицію не знайдено.",
  proposal_already_reviewed: "Рішення щодо цієї пропозиції вже ухвалено.",
  proposal_expired: "Пропозиція застаріла. Запустіть аналіз ще раз.",
  already_processed: "Цю дію вже виконано.",
  invalid_payload: "Дані пропозиції пошкоджено, тому її не виконано.",
  price_changed: "Ціни товарів змінилися після розрахунку. Запустіть аналіз ще раз.",
  product_unavailable: "Товар більше недоступний, тому нічого не змінено.",
  customer_not_found: "Клієнта з цієї пропозиції більше немає в базі магазину.",
  margin_guard:
    "Знижка опустила б ціну нижче собівартості з мінімальною маржею, або собівартість не вказана.",
  no_reachable_customers: "Немає клієнтів, яким зараз можна написати. Нічого не надіслано.",
  goods_already_received: "Товар уже прийнято на склад, тому закупівлю не можна відкотити.",
  store_promo_unsupported:
    "Ваш магазин поки не приймає промокоди від MARQ. Дію скасовано, нікому нічого не надіслано.",
  execution_timeout: "Виконання перервалося. Зміни скасовано.",
  invalid_proposal_transition: "Зараз цю дію виконати не можна. Оновіть сторінку.",
  guardrail_violation: "Захист магазину не дозволив цю дію.",
  telegram_relink_required:
    "Привʼяжіть Telegram ще раз у налаштуваннях MARQ, щоб підтвердити, що ви власник.",
  insight_outdated: "За свіжими даними ця дія вже не потрібна або невигідна.",
  insight_not_found: "Підказку не знайдено.",
  proposal_not_reversible: "Цю дію не можна відкотити.",
};

export function proposalErrorText(code: string | null | undefined): string {
  return (code && MESSAGES[code]) || "Не вдалося виконати дію. Спробуйте ще раз.";
}
