/** Ніша й регіон магазину: tenant_configs.market_niche / market_region. Коди збігаються з CHECK у БД. */
import { z } from "zod";

export const MARKET_NICHES = [
  "clothing",
  "footwear",
  "accessories",
  "cosmetics",
  "electronics",
  "home",
  "kids",
  "food",
  "health",
  "sports",
  "pets",
  "auto",
  "books_hobby",
  "other",
] as const;
export const marketNicheSchema = z.enum(MARKET_NICHES);
export type MarketNiche = z.infer<typeof marketNicheSchema>;

export const MARKET_REGIONS = ["UA", "PL", "EU"] as const;
export const marketRegionSchema = z.enum(MARKET_REGIONS);
export type MarketRegion = z.infer<typeof marketRegionSchema>;

export const NICHE_LABELS: Record<MarketNiche, string> = {
  clothing: "Одяг",
  footwear: "Взуття",
  accessories: "Аксесуари та прикраси",
  cosmetics: "Косметика й догляд",
  electronics: "Електроніка",
  home: "Дім та інтер'єр",
  kids: "Дитячі товари",
  food: "Продукти й напої",
  health: "Здоров'я",
  sports: "Спорт і активний відпочинок",
  pets: "Зоотовари",
  auto: "Автотовари",
  books_hobby: "Книги й хобі",
  other: "Інше або змішаний асортимент",
};

export const REGION_LABELS: Record<MarketRegion, string> = {
  UA: "Україна",
  PL: "Польща",
  EU: "Інші країни ЄС",
};
