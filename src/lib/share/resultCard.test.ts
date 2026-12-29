import { inflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CARD_HEIGHT, CARD_WIDTH, renderResultCardPng } from "./cardImage.server";
import { cardLines, formatCardAmount, plural, resultCardSchema } from "./resultCard";

const card = resultCardSchema.parse({
  token: "0123456789abcdef0123",
  revenue_cents: 12_400_099,
  currency: "UAH",
  orders_count: 87,
  trend: [20, 35, 30, 55, 48, 62, 70, 66, 88, 100],
  period_start: "2026-11-29",
  period_end: "2026-12-29",
  period_days: 30,
  brand_name: "Ґудзик & Нитка",
  referral_code: "ABC123",
});

describe("result card wording", () => {
  it("never rounds a public amount up", () => {
    expect(formatCardAmount(12_400_099, "UAH")).toBe("124 000 ₴");
    expect(formatCardAmount(99_999, "UAH")).toBe("999 ₴");
    expect(formatCardAmount(1_234_567_00, "PLN")).toBe("1 234 567 zł");
    expect(formatCardAmount(100_00, "CZK")).toBe("100 CZK");
  });
  it("uses Ukrainian plurals", () => {
    const f = (n: number) => plural(n, "one", "few", "many");
    expect([1, 2, 5, 11, 12, 21, 22, 111].map(f)).toEqual([
      "one",
      "few",
      "many",
      "many",
      "many",
      "one",
      "few",
      "many",
    ]);
  });
  it("names the period and the amount", () => {
    const l = cardLines(card);
    expect(l.amount).toBe("+124 000 ₴");
    expect(l.headline.join(" ")).toBe("додаткової виручки за 30 днів завдяки MARQ");
    expect(l.period).toBe("29.11.2026 – 29.12.2026");
  });
});

/** Undoes the PNG so that the test checks pixels, not just a header. */
function pixels(png: Uint8Array): Uint8Array {
  const buf = Buffer.from(png);
  const idat: Buffer[] = [];
  for (let at = 8; at < buf.length; ) {
    const len = buf.readUInt32BE(at);
    if (buf.toString("latin1", at + 4, at + 8) === "IDAT")
      idat.push(buf.subarray(at + 8, at + 8 + len));
    at += len + 12;
  }
  return inflateSync(Buffer.concat(idat));
}

describe("result card image", () => {
  it("is a full 1200×630 PNG", async () => {
    const png = await renderResultCardPng(card);
    if (process.env.CARD_OUT) writeFileSync(process.env.CARD_OUT, png);
    const buf = Buffer.from(png);
    expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([buf.readUInt32BE(16), buf.readUInt32BE(20)]).toEqual([CARD_WIDTH, CARD_HEIGHT]);
    expect(pixels(png).length).toBe((CARD_WIDTH * 3 + 1) * CARD_HEIGHT);
  });
  it("changes with the amount and skips a name it cannot draw", async () => {
    const base = pixels(await renderResultCardPng(card));
    const other = pixels(await renderResultCardPng({ ...card, revenueCents: 12_500_000 }));
    expect(Buffer.compare(base, other)).not.toBe(0);
    const none = pixels(await renderResultCardPng({ ...card, brandName: null }));
    const kanji = pixels(await renderResultCardPng({ ...card, brandName: "店" }));
    expect(Buffer.compare(none, kanji)).toBe(0);
  });
});
