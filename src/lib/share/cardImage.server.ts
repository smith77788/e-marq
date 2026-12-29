/**
 * Draws the public result card (1200×630 PNG) in plain TypeScript.
 *
 * The figures on a shared image must be the ones in the database, so the server
 * draws it and never accepts an image from the browser. No WASM, no canvas:
 * the same code runs on Workers and in Node.
 */
import { CARD_FONT, CARD_FONT_MASKS, type GlyphSet } from "./cardFont";
import { cardLines, type ResultCard } from "./resultCard";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

type Rgb = readonly [number, number, number];
type FontName = keyof typeof CARD_FONT;

const WHITE: Rgb = [255, 255, 255];
const MINT: Rgb = [110, 231, 183];
const SOFT: Rgb = [178, 214, 200];
const TOP: Rgb = [6, 46, 36];
const BOTTOM: Rgb = [4, 24, 24];

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream) {
  const body = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(body).arrayBuffer());
}

let masksPromise: Promise<Uint8Array> | undefined;
function loadMasks(): Promise<Uint8Array> {
  masksPromise ??= pipe(
    Uint8Array.from(atob(CARD_FONT_MASKS), (c) => c.charCodeAt(0)),
    new DecompressionStream("deflate"),
  ).catch((e: unknown) => {
    masksPromise = undefined;
    throw e;
  });
  return masksPromise;
}

function textWidth(set: GlyphSet, text: string): number {
  let w = 0;
  for (const ch of text) w += set.glyphs[ch]?.[1] ?? 0;
  return w;
}

class Surface {
  readonly px = new Uint8Array(CARD_WIDTH * CARD_HEIGHT * 3);

  constructor(private readonly masks: Uint8Array) {
    for (let y = 0; y < CARD_HEIGHT; y++) {
      const t = y / (CARD_HEIGHT - 1);
      const row = TOP.map((c, i) => Math.round(c + (BOTTOM[i] - c) * t));
      for (let x = 0; x < CARD_WIDTH; x++) this.px.set(row, (y * CARD_WIDTH + x) * 3);
    }
  }

  private blend(x: number, y: number, color: Rgb, alpha: number) {
    if (x < 0 || y < 0 || x >= CARD_WIDTH || y >= CARD_HEIGHT || alpha <= 0) return;
    const i = (y * CARD_WIDTH + x) * 3;
    for (let c = 0; c < 3; c++) {
      this.px[i + c] = Math.round(this.px[i + c] + (color[c] - this.px[i + c]) * alpha);
    }
  }

  rect(x: number, y: number, w: number, h: number, color: Rgb, alpha = 1) {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.blend(i, j, color, alpha);
  }

  text(font: FontName, x: number, baseline: number, text: string, color: Rgb) {
    const set = CARD_FONT[font];
    let pen = x;
    for (const ch of text) {
      const glyph = set.glyphs[ch];
      if (!glyph) continue;
      const [width, advance, offset] = glyph;
      const left = Math.round(pen) - set.pad;
      for (let j = 0; j < set.height; j++) {
        for (let i = 0; i < width; i++) {
          const a = this.masks[offset + j * width + i];
          if (a) this.blend(left + i, baseline - set.ascent + j, color, a / 255);
        }
      }
      pen += advance;
    }
  }
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) crc = CRC_TABLE[(crc ^ out[i]) & 255] ^ (crc >>> 8);
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
}

async function encodePng(px: Uint8Array): Promise<Uint8Array> {
  const stride = CARD_WIDTH * 3;
  const raw = new Uint8Array((stride + 1) * CARD_HEIGHT);
  for (let y = 0; y < CARD_HEIGHT; y++) {
    const o = y * (stride + 1);
    raw[o] = 1; // "Sub" filter: flat areas become zeros
    for (let i = 0; i < stride; i++) {
      raw[o + 1 + i] = px[y * stride + i] - (i >= 3 ? px[y * stride + i - 3] : 0);
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, CARD_WIDTH);
  view.setUint32(4, CARD_HEIGHT);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const parts = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk("IHDR", header),
    chunk("IDAT", await pipe(raw, new CompressionStream("deflate"))),
    chunk("IEND", new Uint8Array()),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    png.set(p, at);
    at += p.length;
  }
  return png;
}

/** The store name goes on the image only if every letter of it can be drawn. */
function drawableName(name: string | null): string | null {
  if (!name) return null;
  const set = CARD_FONT.text;
  return [...name].every((ch) => set.glyphs[ch]) && textWidth(set, name) <= 640 ? name : null;
}

export async function renderResultCardPng(card: ResultCard): Promise<Uint8Array> {
  const s = new Surface(await loadMasks());
  const lines = cardLines(card);
  const left = 72;

  s.rect(0, 0, CARD_WIDTH, 8, MINT);
  s.text("title", left, 104, "MARQ", MINT);
  const name = drawableName(card.brandName);
  if (name) {
    const w = textWidth(CARD_FONT.text, name);
    s.text("text", CARD_WIDTH - left - w, 100, name, WHITE);
  }

  // Shape of the period only: heights are relative and carry no amounts.
  const barW = 24;
  const gap = 10;
  const chartX = CARD_WIDTH - left - card.trend.length * (barW + gap) + gap;
  card.trend.forEach((v, i) => {
    const h = Math.max(4, Math.round((v / 100) * 150));
    s.rect(chartX + i * (barW + gap), 540 - h, barW, h, MINT, v > 0 ? 0.85 : 0.25);
  });

  s.text("amount", left - 6, 276, lines.amount, WHITE);
  s.text("title", left, 352, lines.headline[0], MINT);
  s.text("title", left, 408, lines.headline[1], MINT);
  s.text("text", left, 500, lines.details, WHITE);
  s.text("text", left, 540, lines.period, SOFT);
  s.text("text", left, 592, lines.method, SOFT);
  return encodePng(s.px);
}
