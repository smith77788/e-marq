/**
 * Джерело сигналів: відкрита статистика переглядів Вікіпедії (Wikimedia Analytics
 * API, дані під CC0). Показує інтерес до теми, а не продажі, тому агент ніколи не
 * діє лише за нею. Запити йдуть по одному: цього просять правила Wikimedia.
 */
import { z } from "zod";
import { isoDay, type DailyViews } from "./detect";

const TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

/** Мовний розділ для країни магазину. Решта країн поки без сигналу. */
const PROJECT_BY_COUNTRY: Readonly<Record<string, string>> = {
  UA: "uk.wikipedia.org",
  PL: "pl.wikipedia.org",
  DE: "de.wikipedia.org",
  AT: "de.wikipedia.org",
  FR: "fr.wikipedia.org",
  IT: "it.wikipedia.org",
  ES: "es.wikipedia.org",
  CZ: "cs.wikipedia.org",
  SK: "sk.wikipedia.org",
  RO: "ro.wikipedia.org",
  LT: "lt.wikipedia.org",
  NL: "nl.wikipedia.org",
};
export const projectForCountry = (country: string): string | null =>
  PROJECT_BY_COUNTRY[country.toUpperCase()] ?? null;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class TrendSourceError extends Error {
  constructor(
    readonly kind: "network" | "rate_limited" | "http" | "bad_response",
    message: string,
  ) {
    super(message);
    this.name = "TrendSourceError";
  }
}

/** Wikimedia просить контакт у User-Agent. Його задає власник платформи в env. */
function userAgent(): string {
  const contact = (process.env.WIKIMEDIA_CONTACT ?? "").replace(/[^\x20-\x7e]|[()]/g, "").trim();
  return contact ? `TrendSniper/1.0 (${contact})` : "TrendSniper/1.0";
}

/** null — 404: для цієї назви або періоду даних немає. */
async function getJson(url: string, fetchFn: FetchLike): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { "User-Agent": userAgent(), Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new TrendSourceError("network", e instanceof Error ? e.message : "network error");
  }
  if (res.status === 404) return null;
  if (res.status === 429) throw new TrendSourceError("rate_limited", "HTTP 429");
  if (!res.ok) throw new TrendSourceError("http", `HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new TrendSourceError("bad_response", "invalid JSON");
  }
}

const viewsSchema = z.object({
  items: z.array(
    z.object({ timestamp: z.string().regex(/^\d{8}/), views: z.number().int().min(0) }),
  ),
});

/**
 * Перегляди людьми (без ботів) за кожен день періоду. API пропускає дні без
 * переглядів, тому пропуски до останнього опублікованого дня — це нулі.
 */
export async function fetchDailyViews(
  project: string,
  article: string,
  from: string,
  to: string,
  fetchFn: FetchLike = fetch,
): Promise<DailyViews[]> {
  const title = encodeURIComponent(article.replaceAll(" ", "_"));
  const compact = (d: string) => d.replaceAll("-", "");
  const json = await getJson(
    `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${project}/all-access/user/${title}/daily/${compact(from)}/${compact(to)}`,
    fetchFn,
  );
  if (json === null) return [];
  const parsed = viewsSchema.safeParse(json);
  if (!parsed.success) throw new TrendSourceError("bad_response", "unexpected shape");
  const byDay = new Map(
    parsed.data.items.map(({ timestamp: t, views }) => [
      `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`,
      views,
    ]),
  );
  const last = [...byDay.keys()].sort().at(-1);
  if (!last) return [];
  const out: DailyViews[] = [];
  for (let ms = Date.parse(from); ms <= Date.parse(last); ms += DAY_MS) {
    const day = isoDay(ms);
    out.push({ day, views: byDay.get(day) ?? 0 });
  }
  return out;
}

const querySchema = z.object({
  query: z
    .object({
      pages: z.array(
        z.object({
          title: z.string(),
          missing: z.boolean().optional(),
          invalid: z.boolean().optional(),
          pageprops: z.object({ disambiguation: z.string().optional() }).optional(),
        }),
      ),
    })
    .optional(),
});

/** Справжня назва статті після перенаправлень; null — статті немає або це сторінка-розвилка. */
export async function resolveArticle(
  project: string,
  title: string,
  fetchFn: FetchLike = fetch,
): Promise<string | null> {
  const clean = title.trim();
  // «|» в API відокремлює кілька назв, решта заборонена в назвах статей.
  if (!clean || clean.length > 200 || /[|#<>[\]{}\n]/.test(clean)) return null;
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    redirects: "1",
    prop: "pageprops",
    ppprop: "disambiguation",
    titles: clean,
  });
  const json = await getJson(`https://${project}/w/api.php?${params}`, fetchFn);
  const parsed = querySchema.safeParse(json);
  if (!parsed.success) throw new TrendSourceError("bad_response", "unexpected shape");
  const page = parsed.data.query?.pages[0];
  if (!page || page.missing || page.invalid || page.pageprops?.disambiguation !== undefined)
    return null;
  return page.title;
}
