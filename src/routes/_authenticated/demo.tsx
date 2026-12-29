/**
 * /demo opens the user's demo workspace and moves on to its dashboard. Every
 * "show me an example" button leads here, so there is one place that can fail
 * and one place to retry.
 */
import { useEffect } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTenantContext } from "@/hooks/useTenantContext";
import { startDemo } from "@/lib/demo/client";

export const Route = createFileRoute("/_authenticated/demo")({ component: DemoLauncher });

function DemoLauncher() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { setCurrentTenantId } = useTenantContext();

  const { mutate, isError, error } = useMutation({
    mutationFn: () => startDemo(),
    onSuccess: async (tenantId) => {
      setCurrentTenantId(tenantId);
      await queryClient.invalidateQueries({ queryKey: ["my-tenants-rpc"] });
      await navigate({ to: "/brand", search: { tenant: tenantId }, replace: true });
    },
  });

  // Strict Mode runs this twice in development; the server returns the same workspace.
  useEffect(() => mutate(), [mutate]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-center">
      {isError ? (
        <>
          <AlertCircle className="h-8 w-8 text-destructive" />
          <p role="alert" className="max-w-sm text-sm text-muted-foreground">
            {error.message}
          </p>
          <Button onClick={() => mutate()}>Спробувати ще раз</Button>
        </>
      ) : (
        <div role="status" className="flex flex-col items-center gap-4">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="font-medium text-foreground">Відкриваємо магазин одягу «Тиха Нитка»</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            Рік замовлень, кілька сотень покупців і п&apos;ять рекомендацій від агентів.
          </p>
        </div>
      )}
    </div>
  );
}
