/** Shown on every page while the demo workspace is open. */
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Loader2, RotateCcw, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useTenantContext } from "@/hooks/useTenantContext";
import { startDemo } from "@/lib/demo/client";

export function DemoBanner() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const { tenants, setCurrentTenantId } = useTenantContext();
  const [resetting, setResetting] = useState(false);

  function openOwnData() {
    const ownTenant = tenants.find((t) => t.status !== "demo");
    if (ownTenant) {
      setCurrentTenantId(ownTenant.tenant_id);
      void navigate({ to: "/brand/integrations", search: { tenant: ownTenant.tenant_id } });
    } else if (user?.is_anonymous) {
      void navigate({ to: "/signup" });
    } else {
      void navigate({ to: "/onboarding" });
    }
  }

  async function reset() {
    setResetting(true);
    try {
      const tenantId = await startDemo({ reset: true });
      setCurrentTenantId(tenantId);
      await queryClient.invalidateQueries();
      await navigate({ to: "/brand", search: { tenant: tenantId } });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Не вдалося почати спочатку.");
    } finally {
      setResetting(false);
    }
  }

  return (
    <section
      aria-label="Демо-режим"
      className="mb-6 flex flex-col gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4 sm:flex-row sm:items-center"
    >
      <FlaskConical className="hidden h-5 w-5 shrink-0 text-primary sm:block" />
      <p className="flex-1 text-sm text-muted-foreground">
        <strong className="font-medium text-foreground">Це демо-магазин.</strong> Покупці й
        замовлення вигадані, повідомлення нікому не надсилаються.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" onClick={() => void reset()} disabled={resetting}>
          {resetting ? <Loader2 className="animate-spin" /> : <RotateCcw />}
          Почати спочатку
        </Button>
        <Button size="sm" onClick={openOwnData}>
          <Upload />
          Завантажити свої дані
        </Button>
      </div>
    </section>
  );
}
