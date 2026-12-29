/** Відкриті проблеми інтеграцій: що сталося, що робити, кнопка ремонту. */
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { HeartPulse } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import type { ProblemCode } from "@/lib/integrations/health/errors";
import { getPlaybook } from "@/lib/integrations/health/playbook";
import { cn } from "@/lib/utils";
import { HealButton } from "./HealButton";

type Scope = { provider: string; code: ProblemCode; message?: string };

export function IntegrationIncidents(props: {
  tenantId: string;
  /** Інцидент, на який веде посилання зі сповіщення. */
  focusId?: string;
  onReconnect: (provider: string, incidentId: string) => void;
  onManage: (provider: string) => void;
}) {
  const { tenantId, focusId } = props;
  const focusRef = useRef<HTMLDivElement | null>(null);
  const { data: incidents = [], error } = useQuery({
    queryKey: ["integration-incidents", tenantId],
    refetchInterval: 60_000,
    queryFn: async () => {
      const { data, error: queryError } = await supabase
        .from("self_heal_incidents")
        .select("id, scope_json, first_seen_at")
        .eq("detector", "integration_health")
        .eq("tenant_id", tenantId)
        .in("status", ["open", "fixing", "monitoring"])
        .order("severity")
        .order("first_seen_at");
      if (queryError) throw queryError;
      return data;
    },
  });

  const focused = incidents.some((i) => i.id === focusId);
  useEffect(() => {
    if (focused) focusRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focused]);

  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Не вдалося завантажити стан інтеграцій: {error.message}
      </p>
    );
  }
  if (incidents.length === 0) return null;

  return (
    <section className="space-y-3" aria-label="Проблеми з інтеграціями">
      {incidents.map((incident) => {
        const scope = incident.scope_json as unknown as Scope;
        const book = getPlaybook(scope.provider, scope.code);
        return (
          <Card
            key={incident.id}
            ref={incident.id === focusId ? focusRef : undefined}
            className={cn(
              "border-destructive/40",
              incident.id === focusId && "ring-2 ring-destructive/50",
            )}
          >
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <HeartPulse className="h-4 w-4 shrink-0 text-destructive" />
                {book.title}
              </CardTitle>
              <CardDescription>
                {book.body} Помічено {new Date(incident.first_seen_at).toLocaleString("uk-UA")}.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <ol className="list-decimal space-y-1 pl-5 text-sm">
                {book.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              {scope.message && (
                <p className="break-words text-xs text-muted-foreground">
                  Технічна причина: {scope.message}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <HealButton
                  tenantId={tenantId}
                  incidentId={incident.id}
                  onNeedsInput={(res) =>
                    book.fixMode === "webhook"
                      ? props.onManage(res.provider)
                      : props.onReconnect(res.provider, incident.id)
                  }
                />
                {book.fixMode === "webhook" && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs"
                    onClick={() => props.onManage(scope.provider)}
                  >
                    Відкрити налаштування вебхука
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}
