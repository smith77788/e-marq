import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

export type TenantAdminAuth =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 403 | 500; error: string };

/** The caller's JWT must belong to an owner or admin of the workspace. */
export async function requireTenantAdmin(
  request: Request,
  tenantId: string,
): Promise<TenantAdminAuth> {
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return { ok: false, status: 401, error: "Увійдіть в акаунт." };
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return { ok: false, status: 500, error: "Сервер не налаштовано." };

  const client = createClient<Database>(url, key, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: user, error: userError } = await client.auth.getUser(token);
  if (userError || !user.user) {
    return { ok: false, status: 401, error: "Сесія завершилась. Увійдіть ще раз." };
  }
  const { data: isAdmin, error } = await client.rpc("is_tenant_admin", { _tenant_id: tenantId });
  if (error) return { ok: false, status: 500, error: "Не вдалося перевірити доступ." };
  return isAdmin
    ? { ok: true, userId: user.user.id }
    : { ok: false, status: 403, error: "Потрібні права власника або адміністратора." };
}
