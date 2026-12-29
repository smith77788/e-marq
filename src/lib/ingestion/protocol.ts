/** Messages between the browser importer and POST /api/ingestion. */
import { z } from "zod";
import { SALE_STATUSES } from "./normalize";

export const MAX_BATCH_ROWS = 1000;

const kind = z.enum(["customers", "orders"]);
const cells = z.record(z.string().max(40), z.string().max(2000));

const options = z.object({
  dateOrder: z.enum(["dmy", "mdy"]),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/),
  statusMap: z
    .record(z.string().max(200), z.enum(SALE_STATUSES))
    .refine((m) => Object.keys(m).length <= 200),
});

/** Rows of one record; `row` is the line number in the file, for error messages. */
const group = z.object({
  row: z.number().int().min(1),
  rows: z.array(cells).min(1).max(MAX_BATCH_ROWS),
});

export const ingestionRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start"),
    tenantId: z.string().uuid(),
    kind,
    source: z.string().regex(/^[a-z0-9_-]{1,64}$/),
    fileName: z.string().max(300),
  }),
  z.object({
    action: z.literal("batch"),
    tenantId: z.string().uuid(),
    jobId: z.string().uuid(),
    batchNo: z.number().int().min(1),
    kind,
    options,
    groups: z.array(group).min(1).max(MAX_BATCH_ROWS),
  }),
  z.object({
    action: z.literal("finish"),
    tenantId: z.string().uuid(),
    jobId: z.string().uuid(),
    /** Set when the browser gave up; stored batches stay. */
    error: z.string().max(500).optional(),
  }),
]);

export type IngestionRequest = z.infer<typeof ingestionRequestSchema>;
export type BatchOptions = z.infer<typeof options>;
export type RowGroup = z.infer<typeof group>;
export type RowIssue = { row: number; message: string };

export type IngestionResponse =
  | { ok: true; jobId: string; imported: number; failed: number; errors: RowIssue[] }
  | { ok: false; error: string };
