/** Server side of an import: validates every record again and writes one batch. */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json } from "@/integrations/supabase/types";
import {
  customerRecordSchema,
  normalizeCustomer,
  normalizeOrder,
  orderRecordSchema,
  type CustomerRecord,
  type OrderRecord,
} from "./normalize";
import type { IngestionRequest, RowIssue } from "./protocol";

type StartRequest = Extract<IngestionRequest, { action: "start" }>;
type BatchRequest = Extract<IngestionRequest, { action: "batch" }>;
type FinishRequest = Extract<IngestionRequest, { action: "finish" }>;
export type BatchResult = { imported: number; failed: number };

export class IngestionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function databaseError(step: string, error: { code?: string; message: string }): IngestionError {
  console.error(`[ingestion] ${step} failed`, error.code, error.message);
  // PGRST202 / 42P01: the code is newer than the database
  if (error.code === "PGRST202" || error.code === "42P01") {
    return new IngestionError("База даних ще не оновлена: застосуйте міграції MARQ.", 503);
  }
  return new IngestionError("Не вдалося записати дані. Спробуйте ще раз.", 500);
}

export async function startImport(input: StartRequest, userId: string): Promise<string> {
  const { data, error } = await supabaseAdmin
    .from("import_jobs")
    .insert({
      tenant_id: input.tenantId,
      source_provider: input.source,
      source_kind: "manual",
      entity_kind: input.kind,
      status: "running",
      created_by: userId,
      started_at: new Date().toISOString(),
      metadata: { file_name: input.fileName },
    })
    .select("id")
    .single();
  if (error) throw databaseError("start", error);
  return data.id;
}

/**
 * Writes already normalised records. Store connectors call this directly:
 * create an import_jobs row with status "running", then send batches 1, 2, 3…
 * Repeating a batch number is safe.
 */
export async function importRecords(input: {
  tenantId: string;
  jobId: string;
  batchNo: number;
  records: CustomerRecord[] | OrderRecord[];
  rejected?: RowIssue[];
}): Promise<BatchResult> {
  const { data, error } = await supabaseAdmin.rpc("import_batch", {
    _tenant_id: input.tenantId,
    _job_id: input.jobId,
    _batch_no: input.batchNo,
    _records: input.records as unknown as Json,
    _rejected: (input.rejected ?? []) as unknown as Json,
  });
  if (error) {
    if (error.message.startsWith("import_")) {
      throw new IngestionError("Імпорт уже завершено або перервано. Почніть його знову.", 409);
    }
    throw databaseError("batch", error);
  }
  return data as BatchResult;
}

export async function importRawBatch(
  input: BatchRequest,
): Promise<BatchResult & { errors: RowIssue[] }> {
  const options = { ...input.options, now: new Date() };
  const records: Array<CustomerRecord | OrderRecord> = [];
  const errors: RowIssue[] = [];
  for (const { row, rows } of input.groups) {
    const result =
      input.kind === "orders" ? normalizeOrder(rows, options) : normalizeCustomer(rows[0]);
    if (!result.ok) {
      errors.push({ row, message: result.message });
      continue;
    }
    const schema = input.kind === "orders" ? orderRecordSchema : customerRecordSchema;
    const checked = schema.safeParse(result.value);
    if (checked.success) records.push(checked.data);
    else errors.push({ row, message: "запис не пройшов перевірку" });
  }
  const result = await importRecords({
    tenantId: input.tenantId,
    jobId: input.jobId,
    batchNo: input.batchNo,
    records: records as CustomerRecord[] | OrderRecord[],
    rejected: errors,
  });
  return { ...result, errors };
}

export async function finishImport(input: FinishRequest): Promise<BatchResult> {
  const { data: job, error } = await supabaseAdmin
    .from("import_jobs")
    .select("rows_imported, rows_failed")
    .eq("id", input.jobId)
    .eq("tenant_id", input.tenantId)
    .single();
  if (error) throw databaseError("finish", error);
  const { error: updateError } = await supabaseAdmin
    .from("import_jobs")
    .update({
      status: input.error ? "failed" : job.rows_failed > 0 ? "completed_with_errors" : "completed",
      finished_at: new Date().toISOString(),
    })
    .eq("id", input.jobId)
    .eq("tenant_id", input.tenantId)
    .eq("status", "running");
  if (updateError) throw databaseError("finish", updateError);
  if (input.error)
    console.error(`[ingestion] job ${input.jobId} aborted by client: ${input.error}`);
  return { imported: job.rows_imported, failed: job.rows_failed };
}
