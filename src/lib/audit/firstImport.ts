import { supabase } from "@/integrations/supabase/client";

/**
 * Чи це перший імпорт замовлень магазину. Викликати ДО запуску імпорту.
 * Якщо перевірити не вдалося, вважаємо, що ні: імпорт важливіший за показ аудиту.
 */
export async function isFirstOrdersImport(tenantId: string): Promise<boolean> {
  const { count, error } = await supabase
    .from("import_jobs")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("entity_kind", "orders")
    .in("status", ["completed", "completed_with_errors"])
    .gt("rows_imported", 0);
  return !error && count === 0;
}
