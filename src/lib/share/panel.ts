/** What the owner's share window shows: get_result_share_panel(). */
import { z } from "zod";

const rule = z.object({ ai_actions: z.number().int(), valid_days: z.number().int() });

export const sharePanelSchema = z.object({
  is_demo: z.boolean(),
  stats: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ok"),
      revenue_cents: z.number(),
      currency: z.string(),
      orders_count: z.number(),
      period_days: z.number(),
    }),
    z.object({
      status: z.literal("insufficient_data"),
      orders_count: z.number(),
      orders_needed: z.number(),
      period_days: z.number(),
    }),
  ]),
  cards: z.array(
    z.object({
      id: z.string(),
      token: z.string(),
      revenue_cents: z.number(),
      currency: z.string(),
      brand_name: z.string().nullable(),
      referral_code: z.string(),
      created_at: z.string(),
      visitors: z.number(),
    }),
  ),
  rules: z.object({ result_share: rule.optional(), store_referral: rule.optional() }),
  visitors_needed: z.number(),
  rewards: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["result_share", "store_referral"]),
      ai_actions: z.number(),
      status: z.enum(["PENDING", "GRANTED"]),
      created_at: z.string(),
    }),
  ),
});
export type SharePanel = z.infer<typeof sharePanelSchema>;

const ERRORS: Record<string, string> = {
  insufficient_data: "Замовлень від дій агентів поки замало для картки.",
  too_many_cards: "За добу можна створити до 10 карток. Спробуйте завтра.",
  demo_workspace: "У демо-магазині дані згенеровані, тому публікувати їх не можна.",
  forbidden: "Створювати картки може лише власник або адміністратор магазину.",
  card_not_found: "Цю картку вже закрито.",
};
export function shareErrorText(e: unknown): string {
  const message = e instanceof Error ? e.message : "";
  return ERRORS[message] ?? "Не вдалося виконати дію. Спробуйте ще раз.";
}

/** Links that open the network's own share window with the card's page. */
export function shareTargets(url: string, text: string) {
  const u = encodeURIComponent(url);
  return [
    { name: "Telegram", href: `https://t.me/share/url?url=${u}&text=${encodeURIComponent(text)}` },
    { name: "Facebook", href: `https://www.facebook.com/sharer/sharer.php?u=${u}` },
    { name: "LinkedIn", href: `https://www.linkedin.com/sharing/share-offsite/?url=${u}` },
  ];
}
