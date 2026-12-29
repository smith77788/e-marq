import { describe, expect, it } from "vitest";
import { fetchDailyViews, projectForCountry, resolveArticle } from "./wikipedia.server";

const reply = (status: number, body: unknown) => async () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

describe("fetchDailyViews", () => {
  it("кодує назву, просить лише людей і заповнює нулями дні без переглядів", async () => {
    let url = "";
    const rows = await fetchDailyViews(
      "uk.wikipedia.org",
      "AC/DC гурт",
      "2026-12-01",
      "2026-12-05",
      async (u) => {
        url = u;
        return Response.json({
          items: [
            { timestamp: "2026120100", views: 5 },
            { timestamp: "2026120300", views: 7 },
          ],
        });
      },
    );
    expect(url).toBe(
      "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/uk.wikipedia.org/all-access/user/AC%2FDC_%D0%B3%D1%83%D1%80%D1%82/daily/20261201/20261205",
    );
    // Дні після останнього опублікованого не вигадуються.
    expect(rows).toEqual([
      { day: "2026-12-01", views: 5 },
      { day: "2026-12-02", views: 0 },
      { day: "2026-12-03", views: 7 },
    ]);
  });

  it("404 — немає даних; решта збоїв мають тип", async () => {
    const get = (status: number, body: unknown) =>
      fetchDailyViews("uk.wikipedia.org", "Х", "2026-12-01", "2026-12-02", reply(status, body));
    await expect(get(404, {})).resolves.toEqual([]);
    await expect(get(429, {})).rejects.toMatchObject({ kind: "rate_limited" });
    await expect(get(503, {})).rejects.toMatchObject({ kind: "http" });
    await expect(get(200, "<html>")).rejects.toMatchObject({ kind: "bad_response" });
    await expect(get(200, { items: [{ timestamp: "x", views: -1 }] })).rejects.toMatchObject({
      kind: "bad_response",
    });
    await expect(
      fetchDailyViews("uk.wikipedia.org", "Х", "2026-12-01", "2026-12-02", async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toMatchObject({ kind: "network" });
  });
});

describe("resolveArticle", () => {
  const page = (p: object) => reply(200, { query: { pages: [p] } });
  it("повертає назву після перенаправлення", async () => {
    await expect(
      resolveArticle("uk.wikipedia.org", "Повербанк", page({ title: "Зовнішній акумулятор" })),
    ).resolves.toBe("Зовнішній акумулятор");
  });
  it("відкидає відсутні статті, сторінки-розвилки й підозрілі назви", async () => {
    await expect(
      resolveArticle("uk.wikipedia.org", "Хх", page({ title: "Хх", missing: true })),
    ).resolves.toBeNull();
    await expect(
      resolveArticle(
        "uk.wikipedia.org",
        "Замок",
        page({ title: "Замок", pageprops: { disambiguation: "" } }),
      ),
    ).resolves.toBeNull();
    const never = async () => {
      throw new Error("must not be called");
    };
    await expect(resolveArticle("uk.wikipedia.org", "A|B", never)).resolves.toBeNull();
  });
});

it("країна без мовного розділу не отримує чужий сигнал", () => {
  expect(projectForCountry("ua")).toBe("uk.wikipedia.org");
  expect(projectForCountry("PL")).toBe("pl.wikipedia.org");
  expect(projectForCountry("US")).toBeNull();
});
