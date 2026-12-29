/**
 * /connect/<code>: the owner of an existing store accepts a referral link and,
 * for a partner, decides in the same step whether to open access to the store.
 */
import { useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AccessRoleSelect, type AccessChoice } from "@/components/partner/AccessRoleSelect";
import { useTenantContext } from "@/hooks/useTenantContext";
import { supabase } from "@/integrations/supabase/client";
import { partnerErrorText } from "@/lib/partners/money";
import { claimReferral, forgetReferral, normalizeReferralCode } from "@/lib/partners/referral";

export const Route = createFileRoute("/_authenticated/connect/$code")({
  head: () => ({ meta: [{ title: "Підключити магазин — MARQ" }] }),
  component: ConnectPage,
});

function ConnectPage() {
  const code = normalizeReferralCode(Route.useParams().code);
  const navigate = useNavigate();
  const { tenants, loading, setCurrentTenantId } = useTenantContext();
  const owned = tenants.filter((t) => t.membership_role === "owner");
  const [picked, setPicked] = useState<string | null>(null);
  const [access, setAccess] = useState<AccessChoice>("none");
  const tenantId = picked ?? owned[0]?.tenant_id ?? null;

  const info = useQuery({
    queryKey: ["referral-info", code],
    enabled: !!code,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_referral_info", { _code: code ?? "" });
      if (error) throw error;
      return data[0] ?? null;
    },
  });
  const isPartner = info.data?.kind === "partner";

  const connect = useMutation({
    mutationFn: async () => {
      if (!code || !tenantId) throw new Error("referral_code_invalid");
      await claimReferral(tenantId, code, "connect");
      if (isPartner && access !== "none") {
        const { error } = await supabase.rpc("set_partner_access", {
          _tenant_id: tenantId,
          _role: access,
        });
        if (error) throw error;
      }
      return tenantId;
    },
    onSuccess: (id) => {
      forgetReferral();
      setCurrentTenantId(id);
      toast.success("Магазин підключено");
      void navigate({ to: isPartner ? "/brand/team" : "/brand", search: { tenant: id } });
    },
    onError: (e) => toast.error(partnerErrorText(e)),
  });

  if (loading || (code && info.isPending)) return <Skeleton className="mx-auto h-64 max-w-lg" />;

  if (!code || info.isError || !info.data) {
    return (
      <Card className="mx-auto max-w-lg">
        <CardHeader>
          <CardTitle>
            {info.isError ? "Не вдалося перевірити посилання" : "Посилання недійсне"}
          </CardTitle>
          <CardDescription>
            {info.isError
              ? "Перевірте інтернет і спробуйте ще раз."
              : "Попросіть партнера надіслати нове посилання."}
          </CardDescription>
        </CardHeader>
        {info.isError && (
          <CardContent>
            <Button onClick={() => void info.refetch()}>Спробувати ще раз</Button>
          </CardContent>
        )}
      </Card>
    );
  }

  return (
    <Card className="mx-auto max-w-lg">
      <CardHeader>
        <CardTitle>
          {isPartner
            ? `Підключити магазин до партнера «${info.data.partner_name}»`
            : "Прийняти запрошення"}
        </CardTitle>
        <CardDescription>
          {isPartner
            ? "Партнер бачитиме назву магазину, його тариф і свою комісію з ваших оплат. Змінити партнера потім не можна, а доступ можна закрити будь-коли."
            : "Магазин буде позначено як запрошений за цим посиланням."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {owned.length === 0 ? (
          <>
            <p className="text-sm text-muted-foreground">
              У вас ще немає магазину. Створіть його, і запрошення буде застосовано автоматично.
            </p>
            <Button asChild>
              <Link to="/onboarding">Створити магазин</Link>
            </Button>
          </>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="store">Магазин</Label>
              <Select value={tenantId ?? undefined} onValueChange={setPicked}>
                <SelectTrigger id="store">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {owned.map((t) => (
                    <SelectItem key={t.tenant_id} value={t.tenant_id}>
                      {t.tenant_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {isPartner && <AccessRoleSelect value={access} onChange={setAccess} />}
            <Button onClick={() => connect.mutate()} disabled={connect.isPending}>
              {connect.isPending ? "Підключаємо…" : "Підключити"}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
