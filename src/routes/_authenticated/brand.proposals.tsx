/** /brand/proposals — картки агентів: «Так», «Ні», «Відкотити». */
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect } from "react";
import { ProposalInbox } from "@/components/owner/proposals/ProposalInbox";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useTenantContext } from "@/hooks/useTenantContext";

type Search = { tenant?: string };

export const Route = createFileRoute("/_authenticated/brand/proposals")({
  validateSearch: (s: Record<string, unknown>): Search => ({
    tenant: typeof s.tenant === "string" ? s.tenant : undefined,
  }),
  head: () => ({ meta: [{ title: "Пропозиції агентів — MARQ" }] }),
  component: ProposalsPage,
});

function ProposalsPage() {
  const { tenant } = Route.useSearch();
  const { current, currentTenantId, setCurrentTenantId, tenants, loading } = useTenantContext();
  useEffect(() => {
    if (tenant && tenant !== currentTenantId) setCurrentTenantId(tenant);
  }, [tenant, currentTenantId, setCurrentTenantId]);

  if (loading) return <Skeleton className="h-64 w-full" />;
  const tenantId = tenant ?? currentTenantId ?? current?.tenant_id ?? tenants[0]?.tenant_id;
  if (!tenantId) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Магазин не обрано</CardTitle>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link to="/brand">До кабінету</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Пропозиції агентів</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Нічого не виконується без вашого «Так». Виконане можна відкотити.
        </p>
      </div>
      <ProposalInbox key={tenantId} tenantId={tenantId} />
    </div>
  );
}
