/** /brand/audit — живий аудит магазину після першого імпорту. */
import { useEffect } from "react";
import { Link, createFileRoute, useSearch } from "@tanstack/react-router";
import { LiveAudit } from "@/components/audit/LiveAudit";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useTenantContext } from "@/hooks/useTenantContext";

type Search = { tenant?: string };

export const Route = createFileRoute("/_authenticated/brand/audit")({
  validateSearch: (s: Record<string, unknown>): Search => ({
    tenant: typeof s.tenant === "string" ? s.tenant : undefined,
  }),
  head: () => ({ meta: [{ title: "Аудит магазину — MARQ" }] }),
  component: AuditPage,
});

function AuditPage() {
  const { tenant: urlTenant } = useSearch({ from: "/_authenticated/brand/audit" });
  const { tenants, currentTenantId, setCurrentTenantId, loading } = useTenantContext();
  const known = (id: string | null | undefined) =>
    id && tenants.some((t) => t.tenant_id === id) ? id : null;
  const tenantId = known(urlTenant) ?? known(currentTenantId) ?? tenants[0]?.tenant_id ?? null;

  useEffect(() => {
    if (tenantId && tenantId !== currentTenantId) setCurrentTenantId(tenantId);
  }, [tenantId, currentTenantId, setCurrentTenantId]);

  const name = tenants.find((t) => t.tenant_id === tenantId)?.tenant_name;
  return (
    <div className="mx-auto max-w-3xl space-y-8 p-4 md:p-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight md:text-3xl">Аудит магазину</h1>
        {name && <p className="mt-1 text-sm text-muted-foreground">{name}</p>}
      </header>
      {loading ? (
        <Skeleton className="h-48 w-full" />
      ) : tenantId ? (
        <LiveAudit key={tenantId} tenantId={tenantId} />
      ) : (
        <div className="space-y-3">
          <p className="text-sm">Спочатку створіть магазин, а потім додайте його замовлення.</p>
          <Button asChild>
            <Link to="/onboarding">Створити магазин</Link>
          </Button>
        </div>
      )}
    </div>
  );
}
