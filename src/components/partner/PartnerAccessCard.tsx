/** Shown to a store that came through a partner: who they are, what they can do. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AccessRoleSelect, type AccessChoice } from "@/components/partner/AccessRoleSelect";
import { supabase } from "@/integrations/supabase/client";
import { partnerErrorText, partnerKindLabel } from "@/lib/partners/money";

export function PartnerAccessCard({ tenantId, isOwner }: { tenantId: string; isOwner: boolean }) {
  const qc = useQueryClient();
  const partner = useQuery({
    queryKey: ["tenant-partner", tenantId],
    enabled: isOwner,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_tenant_partner", { _tenant_id: tenantId });
      if (error) throw error;
      return data[0] ?? null;
    },
  });
  const change = useMutation({
    mutationFn: async (choice: AccessChoice) => {
      const { error } = await supabase.rpc("set_partner_access", {
        _tenant_id: tenantId,
        _role: choice === "none" ? null : choice,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Доступ партнера змінено");
      void qc.invalidateQueries({ queryKey: ["tenant-partner", tenantId] });
      void qc.invalidateQueries({ queryKey: ["team-members", tenantId] });
    },
    onError: (e) => toast.error(partnerErrorText(e)),
  });

  if (partner.isError) {
    return <p className="text-sm text-destructive">Не вдалося завантажити дані партнера.</p>;
  }
  if (!partner.data) return null;
  const { partner_name, partner_kind, contact_email, access_role } = partner.data;
  const value: AccessChoice =
    access_role === "admin" || access_role === "owner" ? "admin" : access_role ? "member" : "none";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Партнер · {partner_name}</CardTitle>
        <CardDescription>
          {partnerKindLabel(partner_kind)} · {contact_email}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <AccessRoleSelect
          value={value}
          onChange={(v) => change.mutate(v)}
          disabled={change.isPending || access_role === "owner"}
        />
      </CardContent>
    </Card>
  );
}
