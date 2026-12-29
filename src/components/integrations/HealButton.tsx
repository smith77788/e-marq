/** Кнопка «Полагодити в 1 клік»: викликає сервер і показує чесний результат. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Wrench } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { authHeaders } from "@/lib/auth/ensureSession";

export type HealResponse = {
  outcome: "fixed" | "needs_input" | "still_failing";
  message: string;
  provider: string;
  steps: string[];
};

async function requestHeal(tenantId: string, incidentId: string): Promise<HealResponse> {
  const res = await fetch("/api/integrations/heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify({ tenantId, incidentId }),
  });
  const json = (await res.json().catch(() => null)) as
    | (HealResponse & { ok: true })
    | { ok: false; error: string }
    | null;
  if (!json) throw new Error(`Сервер відповів помилкою ${res.status}`);
  if (!json.ok) throw new Error(json.error);
  return json;
}

export function useHealIncident(tenantId: string, onNeedsInput?: (res: HealResponse) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (incidentId: string) => requestHeal(tenantId, incidentId),
    onSuccess: (res) => {
      if (res.outcome === "fixed") {
        toast.success("Полагоджено", { description: res.message });
      } else if (res.outcome === "needs_input" && onNeedsInput) {
        toast.info("Потрібна ваша дія", { description: res.message });
        onNeedsInput(res);
      } else {
        toast.warning("Поки не вдалося", { description: res.message });
      }
    },
    onError: (e: Error) => toast.error("Не вдалося полагодити", { description: e.message }),
    onSettled: () => {
      for (const key of [
        ["integration-incidents", tenantId],
        ["tenant-integrations", tenantId],
        ["import-jobs", tenantId],
        ["nc-notifs"],
        ["nc-unread"],
      ]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

export function HealButton(props: {
  tenantId: string;
  incidentId: string;
  onNeedsInput?: (res: HealResponse) => void;
}) {
  const heal = useHealIncident(props.tenantId, props.onNeedsInput);
  return (
    <Button
      size="sm"
      className="h-8 text-xs"
      disabled={heal.isPending}
      onClick={() => heal.mutate(props.incidentId)}
    >
      {heal.isPending ? (
        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
      ) : (
        <Wrench className="mr-1 h-3 w-3" />
      )}
      {heal.isPending ? "Перевіряю…" : "Полагодити в 1 клік"}
    </Button>
  );
}
