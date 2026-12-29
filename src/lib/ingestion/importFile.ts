/**
 * Browser side of an import. The file is read twice as a stream: first to check
 * it and show problems before anything is written, then to send it in batches.
 */
import { CsvFormatError, readCsv, uniqueHeaders } from "./csvReader";
import type { ImportKind, Mapping } from "./fields";
import {
  dateOrderHint,
  normalizeCustomer,
  normalizeOrder,
  parseStatus,
  statusKey,
  type CustomerRecord,
  type Normalized,
  type NormalizeOptions,
  type OrderRecord,
  type RawRow,
} from "./normalize";
import {
  MAX_BATCH_ROWS,
  type BatchOptions,
  type IngestionRequest,
  type IngestionResponse,
  type RowGroup,
  type RowIssue,
} from "./protocol";

const MAX_CSV_BYTES = 500 * 1024 * 1024;
const MAX_EXCEL_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_CHARS = 2_000_000;
const MAX_ISSUES = 20;

export type OpenedFile = {
  name: string;
  stream: () => ReadableStream<Uint8Array>;
  headers: string[];
};
export type FileCheck = {
  rows: number;
  records: number;
  valid: number;
  issues: RowIssue[];
  issueCount: number;
  warnings: RowIssue[];
  warningCount: number;
  /** Status texts nobody has explained yet, with their number of orders. */
  unknownStatuses: Array<{ status: string; count: number }>;
  dateOrder: "dmy" | "mdy";
  /** True when no date in the file shows which part is the day. */
  dateOrderIsGuess: boolean;
};
export type ImportOutcome = { imported: number; failed: number; errors: RowIssue[] };

export async function openFile(file: File): Promise<OpenedFile> {
  const extension = file.name.toLowerCase().split(".").pop();
  let source: Blob = file;
  if (extension === "xlsx" || extension === "xls") {
    // An Excel file is a compressed archive and cannot be read piece by piece.
    if (file.size > MAX_EXCEL_BYTES) {
      throw new Error("Excel-файл більший за 10 МБ. Збережіть його як CSV і завантажте знову.");
    }
    source = new Blob([await excelToCsv(await file.arrayBuffer())]);
  } else if (file.size > MAX_CSV_BYTES) {
    throw new Error("Файл більший за 500 МБ. Розділіть його на частини.");
  }
  const stream = () => source.stream() as ReadableStream<Uint8Array>;
  for await (const record of readCsv(stream())) {
    return { name: file.name, stream, headers: uniqueHeaders(record.cells) };
  }
  throw new CsvFormatError("Файл порожній.");
}

export async function excelToCsv(data: ArrayBuffer): Promise<string> {
  const XLSX = await import("xlsx");
  const book = XLSX.read(data, { type: "array", cellDates: true });
  const sheet = book.Sheets[book.SheetNames[0]];
  if (!sheet) throw new CsvFormatError("У файлі немає жодного аркуша.");
  // Use stored values: what Excel displays depends on the author's locale.
  for (const address of Object.keys(sheet)) {
    const cell = sheet[address] as { t?: string; v?: unknown; w?: string };
    if (address.startsWith("!") || !cell) continue;
    if (cell.v instanceof Date) {
      const local = new Date(cell.v.getTime() - cell.v.getTimezoneOffset() * 60_000);
      sheet[address] = { t: "s", v: local.toISOString().slice(0, 19).replace("T", " ") };
    } else if (cell.t === "n") {
      sheet[address] = { t: "s", v: String(cell.v) };
    }
  }
  return XLSX.utils.sheet_to_csv(sheet, { FS: ",", RS: "\n" });
}

/** Rows as mapped cells, with consecutive rows of one order joined. */
async function* readGroups(
  file: OpenedFile,
  kind: ImportKind,
  mapping: Mapping,
): AsyncGenerator<RowGroup & { split: boolean }> {
  const columns = Object.entries(mapping)
    .filter(([, header]) => header)
    .map(([field, header]) => [field, file.headers.indexOf(header)] as const);
  const closed = new Set<string>();
  let current: (RowGroup & { split: boolean }) | null = null;
  let currentId = "";
  let isHeader = true;

  for await (const record of readCsv(file.stream())) {
    if (isHeader) {
      isHeader = false;
      continue;
    }
    const row: RawRow & Record<string, string> = {};
    for (const [field, index] of columns) {
      const value = record.cells[index]?.trim();
      if (value) row[field] = value.slice(0, 2000);
    }
    const id = kind === "orders" ? (row.externalId ?? "") : "";
    if (current && id && id === currentId && current.rows.length < MAX_BATCH_ROWS) {
      current.rows.push(row);
      continue;
    }
    if (current) yield current;
    // The same number again after other orders would overwrite the first part.
    const split = id !== "" && (closed.has(id) || id === currentId);
    if (id) closed.add(id);
    current = { row: record.line, rows: [row], split };
    currentId = id;
  }
  if (current) yield current;
}

const SPLIT_MESSAGE =
  "рядки цього замовлення стоять у файлі не поруч: відсортуйте файл за номером замовлення";

/**
 * The file as normalised records, entirely in the browser: nothing is sent
 * anywhere. `rowCount` is the number of file rows behind the record.
 */
export async function* readRecords(
  file: OpenedFile,
  kind: ImportKind,
  mapping: Mapping,
  options: NormalizeOptions,
): AsyncGenerator<{
  row: number;
  rowCount: number;
  status: string;
  result: Normalized<OrderRecord | CustomerRecord>;
}> {
  for await (const { row, rows, split } of readGroups(file, kind, mapping)) {
    const result: Normalized<OrderRecord | CustomerRecord> = split
      ? { ok: false, message: SPLIT_MESSAGE }
      : kind === "orders"
        ? normalizeOrder(rows, options)
        : normalizeCustomer(rows[0]);
    const status = rows.map((r) => r.status).find(Boolean) ?? "";
    yield { row, rowCount: rows.length, status, result };
  }
}

/** Decides once per file how 05/06/2024 is read; `guess` when nothing in it tells. */
export async function detectDateOrder(
  file: OpenedFile,
  mapping: Mapping,
): Promise<{ dateOrder: "dmy" | "mdy" | null; guess: boolean }> {
  let hint: "dmy" | "mdy" | null = null;
  let ambiguous = false;
  for await (const { rows } of readGroups(file, "orders", mapping)) {
    const raw = rows[0].placedAt ?? "";
    const found = dateOrderHint(raw);
    if (found && hint && found !== hint) {
      throw new Error(
        "У файлі змішані формати дат (день/місяць і місяць/день). Виправте колонку з датою.",
      );
    }
    hint ??= found;
    ambiguous ||= /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(raw);
  }
  return { dateOrder: hint, guess: ambiguous && !hint };
}

export async function checkFile(
  file: OpenedFile,
  kind: ImportKind,
  mapping: Mapping,
  statusMap: BatchOptions["statusMap"],
  dateOrderChoice: "dmy" | "mdy" | null,
): Promise<FileCheck> {
  // The date order must be known before the first row can be judged.
  const detected =
    kind === "orders" ? await detectDateOrder(file, mapping) : { dateOrder: null, guess: false };
  const dateOrder = detected.dateOrder ?? dateOrderChoice ?? "dmy";
  const options = { dateOrder, defaultCurrency: "UAH", statusMap, now: new Date() };
  const check: FileCheck = {
    rows: 0,
    records: 0,
    valid: 0,
    issues: [],
    issueCount: 0,
    warnings: [],
    warningCount: 0,
    unknownStatuses: [],
    dateOrder,
    dateOrderIsGuess: detected.guess,
  };
  const unknown = new Map<string, number>();

  for await (const { row, rowCount, status, result } of readRecords(file, kind, mapping, options)) {
    check.rows += rowCount;
    check.records++;
    if (status && !parseStatus(status, statusMap)) {
      unknown.set(statusKey(status), (unknown.get(statusKey(status)) ?? 0) + 1);
    }
    if (!result.ok) {
      check.issueCount++;
      if (check.issues.length < MAX_ISSUES) check.issues.push({ row, message: result.message });
      continue;
    }
    check.valid++;
    if (result.warnings.length) {
      check.warningCount++;
      if (check.warnings.length < MAX_ISSUES) {
        check.warnings.push({ row, message: result.warnings.join("; ") });
      }
    }
  }
  check.unknownStatuses = [...unknown]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));
  return check;
}

export type Send = (request: IngestionRequest) => Promise<IngestionResponse>;

export async function importFile(input: {
  file: OpenedFile;
  kind: ImportKind;
  mapping: Mapping;
  tenantId: string;
  source: string;
  options: BatchOptions;
  send: Send;
  onProgress?: (done: { imported: number; failed: number }) => void;
}): Promise<ImportOutcome> {
  const { file, kind, mapping, tenantId, options, send } = input;
  const call = async (request: IngestionRequest) => {
    const response = await send(request);
    if (!response.ok) throw new Error(response.error);
    return response;
  };
  const { jobId } = await call({
    action: "start",
    tenantId,
    kind,
    source: input.source,
    fileName: file.name.slice(0, 300),
  });
  const errors: RowIssue[] = [];
  let splitCount = 0;
  let batchNo = 0;
  let groups: RowGroup[] = [];
  let size = 0;
  let chars = 0;

  const flush = async () => {
    if (!groups.length) return;
    const result = await call({
      action: "batch",
      tenantId,
      jobId,
      batchNo: ++batchNo,
      kind,
      options,
      groups,
    });
    groups = [];
    size = 0;
    chars = 0;
    if (errors.length < 100) errors.push(...result.errors.slice(0, 100 - errors.length));
    input.onProgress?.({ imported: result.imported, failed: result.failed + splitCount });
  };

  try {
    for await (const { row, rows, split } of readGroups(file, kind, mapping)) {
      if (split) {
        splitCount++;
        if (errors.length < 100) errors.push({ row, message: SPLIT_MESSAGE });
        continue;
      }
      const weight = rows.reduce(
        (sum, r) => sum + Object.values(r).reduce((n, v) => n + (v?.length ?? 0) + 20, 0),
        0,
      );
      if (size + rows.length > MAX_BATCH_ROWS || chars + weight > MAX_BATCH_CHARS) await flush();
      groups.push({ row, rows: rows as Array<Record<string, string>> });
      size += rows.length;
      chars += weight;
    }
    await flush();
    const done = await call({ action: "finish", tenantId, jobId });
    return { imported: done.imported, failed: done.failed + splitCount, errors };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Best effort: the original error matters more than failing to record it.
    await send({ action: "finish", tenantId, jobId, error: message.slice(0, 500) }).catch(
      () => null,
    );
    throw error;
  }
}
