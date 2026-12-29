import { describe, expect, it } from "vitest";
import { detectDelimiter, readCsv, uniqueHeaders } from "./csvReader";

function streamOf(bytes: Uint8Array, chunk = bytes.length || 1) {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}
async function parse(input: string | Uint8Array, chunk?: number) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const out: Array<{ line: number; cells: string[] }> = [];
  for await (const r of readCsv(streamOf(bytes, chunk))) out.push(r);
  return out;
}

describe("readCsv", () => {
  const tricky =
    '\uFEFFназва;сума\r\n"Сукня ""Літо""; синя";10\r\n\r\n"два\nрядки";20\r\nостання;30';
  const expected = [
    { line: 1, cells: ["назва", "сума"] },
    { line: 2, cells: ['Сукня "Літо"; синя', "10"] },
    { line: 4, cells: ["два\nрядки", "20"] },
    { line: 6, cells: ["остання", "30"] },
  ];

  it("reads quotes, line breaks in cells, blank lines and a missing final newline", async () => {
    expect(await parse(tricky)).toEqual(expected);
  });

  it("gives the same result when every byte arrives separately past the sample", async () => {
    // Pad the header so the tricky part is after the 64 KB encoding sample.
    const pad = `x;${"y".repeat(100)}\r\n`.repeat(700);
    const whole = await parse(pad + tricky.slice(1));
    const bytewise = await parse(pad + tricky.slice(1), 1);
    expect(bytewise).toEqual(whole);
    expect(bytewise.slice(700).map((r) => r.cells)).toEqual(expected.map((r) => r.cells));
  });

  it("reads windows-1251 exports", async () => {
    // "Имя,Ок" in cp1251
    const bytes = new Uint8Array([0xc8, 0xec, 0xff, 0x2c, 0xce, 0xea, 0x0a]);
    expect((await parse(bytes))[0].cells).toEqual(["Имя", "Ок"]);
  });

  it("obeys the Excel sep= line", async () => {
    expect(await parse("sep=;\r\na,b;c\r\n")).toEqual([{ line: 2, cells: ["a,b", "c"] }]);
  });

  it("rejects an unclosed quote instead of swallowing the file", async () => {
    await expect(parse('a,b\n"oops,1\n2,3\n')).rejects.toThrow("не закриті лапки");
  });

  it("does not slow down on a huge first line", async () => {
    const started = performance.now();
    expect(await parse("x".repeat(900_000), 10_000)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("stops without reading the rest when the consumer stops", async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new TextEncoder().encode("a,b\n".repeat(20_000)));
      },
    });
    for await (const _ of readCsv(endless)) break;
    expect(pulls).toBeLessThan(5);
  });
});

it("detects the delimiter outside quotes", () => {
  expect(detectDelimiter('"a,b,c,d";x;y\n')).toBe(";");
  expect(detectDelimiter("a\tb\tc\n")).toBe("\t");
});

it("makes headers unique", () => {
  expect(uniqueHeaders(["Сума", "", "Сума "])).toEqual(["Сума", "Колонка 2", "Сума (2)"]);
});
