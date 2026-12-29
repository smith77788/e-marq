/**
 * Що сказати власнику і що зробити по кнопці «Полагодити в 1 клік».
 * Чистий модуль: використовується і воркером, і UI.
 */
import type { ProblemCode } from "./errors";

/**
 * retry     — кнопка сама перевіряє звʼязок і повторює імпорт;
 * reconnect — потрібен новий ключ, який може створити лише власник: кнопка
 *             перевіряє, чи ключ не запрацював, і відкриває форму;
 * webhook   — кнопка підтягує пропущені дані через API; налаштування вебхука
 *             на боці магазину показуємо в інструкції.
 */
export type FixMode = "retry" | "reconnect" | "webhook";

export type Playbook = {
  title: string;
  body: string;
  steps: string[];
  fixMode: FixMode;
  severity: "p1" | "p2";
};

const NAMES: Record<string, string> = {
  shopify: "Shopify",
  woocommerce: "WooCommerce",
  keycrm: "KeyCRM",
  horoshop: "Хорошоп",
  salesdrive: "SalesDrive",
  dntrade: "DN Trade",
  stripe: "Stripe",
  bitrix24: "Bitrix24",
  poster_pos: "Poster POS",
  google_sheets: "Google Sheets",
  rest_api: "REST API",
};

export function providerName(provider: string): string {
  return NAMES[provider] ?? provider;
}

const NEW_KEY_STEPS: Record<string, string[]> = {
  shopify: [
    "Відкрийте Shopify Admin → Settings → Apps and sales channels → Develop apps.",
    "Виберіть застосунок для MARQ. Перевірте дозволи read_products, read_customers, read_orders.",
    "Перевстановіть застосунок (Uninstall, потім Install) і скопіюйте новий Admin API access token.",
  ],
  woocommerce: [
    "Відкрийте WordPress Admin → WooCommerce → Settings → Advanced → REST API.",
    "Натисніть «Add key», виберіть доступ Read.",
    "Скопіюйте Consumer key і Consumer secret.",
  ],
  keycrm: [
    "Відкрийте налаштування KeyCRM під обліковим записом адміністратора.",
    "Знайдіть розділ з API-ключем і створіть або скопіюйте чинний ключ.",
  ],
  horoshop: [
    "Відкрийте адмін-панель Хорошоп під обліковим записом адміністратора.",
    "Перевірте логін і пароль користувача, через якого працює API.",
  ],
  dntrade: [
    "Відкрийте кабінет DN Trade → Профіль → API.",
    "Створіть новий ApiKey з правами читання і скопіюйте його.",
  ],
  stripe: [
    "Відкрийте Stripe Dashboard → Developers → API keys.",
    "Створіть Restricted key з правами Read для Customers, Charges, PaymentIntents.",
  ],
  bitrix24: [
    "Відкрийте Bitrix24 → «Розробникам» → «Інші» → «Inbound webhook».",
    "Створіть вебхук з дозволом crm і скопіюйте його повний URL.",
  ],
  poster_pos: [
    "Відкрийте Poster → Налаштування → Інтеграції.",
    "Створіть або оновіть Application Token і скопіюйте його.",
  ],
  google_sheets: [
    "Відкрийте таблицю в Google Sheets → «Поділитися».",
    "Увімкніть «Усі, хто має посилання» з роллю «Читач».",
  ],
};

function newKeySteps(provider: string): string[] {
  return [
    ...(NEW_KEY_STEPS[provider] ?? [
      `Відкрийте кабінет ${providerName(provider)} і створіть новий ключ доступу з правами читання.`,
    ]),
    "Поверніться в MARQ, натисніть «Полагодити в 1 клік» і вставте нові дані. Імпорт запуститься сам.",
  ];
}

export function getPlaybook(provider: string, code: ProblemCode): Playbook {
  const name = providerName(provider);
  switch (code) {
    case "auth_expired":
      return {
        title: `${name}: ключ доступу більше не діє`,
        body: `${name} відхиляє наш ключ, тому нові дані не надходять. Потрібен новий ключ.`,
        steps: newKeySteps(provider),
        fixMode: "reconnect",
        severity: "p1",
      };
    case "missing_scope":
      return {
        title: `${name}: бракує прав доступу`,
        body: `${name} не дає прочитати дані магазину. Ключу потрібні права на читання.`,
        steps: newKeySteps(provider),
        fixMode: "reconnect",
        severity: "p1",
      };
    case "bad_config":
      return {
        title: `${name}: неправильна адреса або налаштування`,
        body: `Не знаходимо ваш магазин за збереженою адресою або бракує даних для підключення.`,
        steps: [
          "Перевірте, що адреса магазину відкривається у браузері і не змінилася.",
          ...newKeySteps(provider),
        ],
        fixMode: "reconnect",
        severity: "p1",
      };
    case "account_suspended":
      return {
        title: `${name}: магазин призупинено`,
        body: `${name} повідомляє, що обліковий запис заблоковано або не оплачено.`,
        steps: [
          `Увійдіть у кабінет ${name} і перевірте оплату та статус магазину.`,
          "Коли магазин знову запрацює, натисніть «Полагодити в 1 клік».",
        ],
        fixMode: "retry",
        severity: "p1",
      };
    case "format_changed":
      return {
        title: `${name}: змінився формат даних`,
        body: `${name} відповідає, але у форматі, який ми не можемо прочитати.`,
        steps: [
          "Перевірте, що адреса веде саме на API або файл, а не на сторінку входу.",
          "Якщо ви змінювали структуру даних, поверніть попередній формат.",
          "Натисніть «Полагодити в 1 клік», щоб перевірити ще раз.",
        ],
        fixMode: "retry",
        severity: "p2",
      };
    case "rate_limited":
    case "provider_down":
    case "network":
    case "unknown":
      return {
        title: `${name}: немає стабільного звʼязку`,
        body: `Кілька перевірок поспіль не вдалося отримати дані з ${name}. Ми перевіряємо щогодини і самі повідомимо, коли звʼязок відновиться.`,
        steps: [
          `Перевірте, чи відкривається ваш магазин або кабінет ${name}.`,
          "Якщо відкривається, натисніть «Полагодити в 1 клік»: ми перевіримо звʼязок і повторимо імпорт.",
        ],
        fixMode: "retry",
        severity: "p2",
      };
    case "webhook_signature":
      return {
        title: `${name}: вебхуки приходять з неправильним секретом`,
        body: "Ми відхиляємо миттєві оновлення, бо їхній підпис не збігається із секретом у MARQ.",
        steps: [
          "Натисніть «Полагодити в 1 клік»: ми підтягнемо пропущені дані напряму.",
          `Відкрийте картку ${name} на цій сторінці і скопіюйте секрет вебхука.`,
          `Вставте його в налаштуваннях вебхуків ${name}.`,
        ],
        fixMode: "webhook",
        severity: "p2",
      };
    case "webhook_format":
      return {
        title: `${name}: змінився формат вебхука`,
        body: "Миттєві оновлення приходять без потрібних полів, тому частину даних не збережено.",
        steps: [
          "Натисніть «Полагодити в 1 клік»: ми підтягнемо пропущені дані напряму.",
          `Перевірте в ${name}, що вебхук надсилає JSON і підписаний на товари, клієнтів або замовлення.`,
          "Якщо вебхук проходить через Zapier чи Make, перевірте назви полів у сценарії.",
        ],
        fixMode: "webhook",
        severity: "p2",
      };
    case "sync_failed":
      return {
        title: `${name}: останній імпорт не вдався`,
        body: "Звʼязок працює, але останній імпорт завершився помилкою, тому дані застаріли.",
        steps: [
          "Натисніть «Полагодити в 1 клік», щоб повторити імпорт.",
          "Якщо помилка повториться, відкрийте «Журнал імпортів» нижче: там видно причину.",
        ],
        fixMode: "retry",
        severity: "p2",
      };
    case "sync_stuck":
      return {
        title: `${name}: імпорт завис`,
        body: "Імпорт почався понад годину тому і не завершився.",
        steps: ["Натисніть «Полагодити в 1 клік»: ми закриємо завислий імпорт і запустимо новий."],
        fixMode: "retry",
        severity: "p2",
      };
  }
}
