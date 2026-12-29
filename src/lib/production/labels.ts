/** Ukrainian wording for codes that the production API and database return. */
export const STATUS_LABEL = {
  QUEUED: "У черзі",
  WAITING_APPROVAL: "Чекає вашого рішення",
  OFFERED: "Передано майстерні",
  PRODUCING: "Виготовляється",
  NEEDS_REVIEW: "Перевірте розміри",
  COMPLETED: "Готово",
  FAILED: "Не вдалося",
  CANCELLED: "Скасовано",
} as const;

const TEXT: Record<string, string> = {
  not_paid: "Замовлення ще не оплачено. Після оплати завдання рушить далі саме.",
  no_nodes: "Немає жодної активної майстерні. Підключіть її нижче.",
  none_online: "Жодна майстерня зараз не на зв’язку.",
  none_capable: "Жоден верстат не підходить: замалий стіл або немає потрібного матеріалу.",
  order_cancelled: "Замовлення скасовано.",
  order_not_paid: "Замовлення вже не має статусу «оплачено».",
  abandoned: "Замовлення не оплатили за 30 днів, мірки видалено.",
  rejected_by_owner: "Ви відхилили.",
  approval_expired: "Рішення не прийняли вчасно.",
  recalled_by_owner: "Ви відкликали завдання до початку друку.",
  node_unavailable: "Майстерню вимкнено до передачі файлу.",
  design_changed: "Розрахунок змінився після схвалення. Створіть завдання ще раз.",
  inspection_failed: "Розміри виробу не збіглися з проєктом.",
  production_already_started: "Друк уже почався, відкликати не можна.",
  part_already_in_production: "Для цієї позиції така стелька вже виготовляється.",
  order_item_not_found: "Позицію замовлення не знайдено.",
  workspace_admin_required: "Це може зробити лише власник або адміністратор.",
  sign_in_required: "Увійдіть ще раз.",
  heel_must_be_narrower_than_ball: "П’ята має бути вужчою за передню частину стопи.",
  implausible_width_for_length:
    "Ширина не відповідає довжині. Перевірте мірки, вони мають бути в міліметрах.",
  implausible_heel_for_ball: "П’ята надто вузька для цієї стопи. Перевірте мірки.",
  invalid_request: "Перевірте заповнені поля.",
};

export function explain(code: string | null | undefined): string {
  if (!code) return "";
  return TEXT[code] ?? code;
}
