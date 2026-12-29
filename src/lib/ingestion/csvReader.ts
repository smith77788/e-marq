/**
 * Incremental CSV reader (RFC 4180 plus what real exports contain).
 *
 * The file is consumed as a byte stream, so memory use does not depend on its
 * size. Decoding is done here because Papa Parse decodes each chunk on its own
 * and breaks Cyrillic letters that fall on a chunk boundary.
 */
export type CsvRecord = { line: number; cells: string[] };

const DELIMITERS = [";", ",", "\t", "|"] as const;
/** One record longer than this means an unclosed quote, not data. */
const MAX_RECORD_CHARS = 1_000_000;

export class CsvFormatError extends Error {}

/** UTF-8 when the sample is valid UTF-8, otherwise the encoding of 1C/BAS exports. */
export function detectEncoding(sample: Uint8Array): "utf-8" | "utf-16le" | "windows-1251" {
  if (sample[0] === 0xff && sample[1] === 0xfe) return "utf-16le";
  try {
    // stream: true tolerates a character cut in half at the end of the sample
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
    return "utf-8";
  } catch {
    return "windows-1251";
  }
}

export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n|\r/).find((l) => l.trim() !== "") ?? "";
  const unquoted = firstLine.replace(/"(?:[^"]|"")*"/g, "");
  let best: string = ",";
  let bestCount = 0;
  for (const d of DELIMITERS) {
    const count = unquoted.split(d).length - 1;
    if (count > bestCount) [best, bestCount] = [d, count];
  }
  return best;
}

/** True once a non-blank line is complete. Linear, unlike a backtracking regex. */
function hasFirstLine(text: string): boolean {
  const start = text.search(/\S/);
  return start >= 0 && text.slice(start).search(/[\n\r]/) >= 0;
}

async function* decodedText(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  try {
    let head = new Uint8Array(0);
    let decoder: TextDecoder | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (!decoder) {
        if (value) {
          const joined = new Uint8Array(head.length + value.length);
          joined.set(head);
          joined.set(value, head.length);
          head = joined;
        }
        if (!done && head.length < 65_536) continue;
        decoder = new TextDecoder(detectEncoding(head));
        yield decoder.decode(head, { stream: !done });
      } else if (value) {
        yield decoder.decode(value, { stream: true });
      }
      if (done) {
        yield decoder.decode();
        return;
      }
    }
  } finally {
    // Also runs when the consumer stops early: releases the file.
    await reader.cancel().catch(() => undefined);
  }
}

export async function* readCsv(stream: ReadableStream<Uint8Array>): AsyncGenerator<CsvRecord> {
  let delimiter = "";
  let pendingHead = "";
  let cells: string[] = [];
  let cell = "";
  let recordChars = 0;
  let inQuotes = false;
  /** The previous character was a quote inside a quoted cell: closing or escaped? */
  let quotePending = false;
  let skipLineFeed = false;
  let line = 1;
  let recordLine = 1;

  const finishRecord = (): CsvRecord | null => {
    cells.push(cell);
    const record = { line: recordLine, cells };
    cells = [];
    cell = "";
    recordChars = 0;
    recordLine = line;
    return record.cells.some((c) => c.trim() !== "") ? record : null;
  };

  function* consume(text: string): Generator<CsvRecord> {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (skipLineFeed) {
        skipLineFeed = false;
        if (ch === "\n") continue;
      }
      if (inQuotes) {
        if (quotePending) {
          quotePending = false;
          if (ch === '"') {
            cell += '"';
            continue;
          }
          inQuotes = false; // the quote was closing; handle ch below
        } else if (ch === '"') {
          quotePending = true;
          continue;
        } else {
          if (ch === "\n") line++;
          cell += ch;
          if (++recordChars > MAX_RECORD_CHARS) {
            throw new CsvFormatError(`Рядок ${recordLine}: не закриті лапки.`);
          }
          continue;
        }
      }
      if (ch === '"' && cell === "") {
        inQuotes = true;
      } else if (ch === delimiter) {
        cells.push(cell);
        cell = "";
      } else if (ch === "\n" || ch === "\r") {
        skipLineFeed = ch === "\r";
        line++;
        const record = finishRecord();
        if (record) yield record;
      } else {
        cell += ch;
        if (++recordChars > MAX_RECORD_CHARS) {
          throw new CsvFormatError(`Рядок ${recordLine}: занадто довгий рядок.`);
        }
      }
    }
  }

  for await (const chunk of decodedText(stream)) {
    if (delimiter) {
      yield* consume(chunk);
      continue;
    }
    pendingHead += chunk;
    if (!hasFirstLine(pendingHead) && pendingHead.length < MAX_RECORD_CHARS) continue;
    pendingHead = pendingHead.replace(/^\uFEFF/, "");
    // Excel writes "sep=;" as the first line of some exports
    const sep = /^sep=(.)\r?\n/i.exec(pendingHead);
    if (sep) {
      pendingHead = pendingHead.slice(sep[0].length);
      line = recordLine = 2;
    }
    delimiter = sep ? sep[1] : detectDelimiter(pendingHead);
    yield* consume(pendingHead);
  }
  if (!delimiter && pendingHead) {
    pendingHead = pendingHead.replace(/^\uFEFF/, "");
    delimiter = detectDelimiter(pendingHead);
    yield* consume(pendingHead);
  }
  if (inQuotes && !quotePending) throw new CsvFormatError(`Рядок ${recordLine}: не закриті лапки.`);
  const last = finishRecord();
  if (last) yield last;
}

/** Column names must be unique and non-empty to be usable in a mapping. */
export function uniqueHeaders(cells: string[]): string[] {
  const seen = new Map<string, number>();
  return cells.map((raw, i) => {
    const name = raw.trim() || `Колонка ${i + 1}`;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name} (${n})`;
  });
}
