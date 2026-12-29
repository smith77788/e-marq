/**
 * Owner's side of an acquisition: consent to a valuation, and the one-time
 * hand-over to autopilot after a signed deal.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Bot, Loader2, Scale } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { acquisitionError, parseMoneyToCents, stopReasonLabel } from "@/lib/acquisitions/labels";
import { supabase } from "@/integrations/supabase/client";

export function BusinessValuationCard({ tenantId }: { tenantId: string }) {
  const query = useQuery({
    queryKey: ["business-valuation", tenantId],
    queryFn: async () => {
      const [consent, offer, autopilot] = await Promise.all([
        supabase
          .from("asset_valuation_consents")
          .select("*")
          .eq("tenant_id", tenantId)
          .maybeSingle(),
        supabase
          .from("acquisition_offers")
          .select("id, deal_type, signed_document")
          .eq("tenant_id", tenantId)
          .eq("status", "SIGNED")
          .maybeSingle(),
        supabase.from("store_autopilot").select("*").eq("tenant_id", tenantId).maybeSingle(),
      ]);
      const error = consent.error ?? offer.error ?? autopilot.error;
      if (error) throw error;
      return { consent: consent.data, offer: offer.data, autopilot: autopilot.data };
    },
  });

  if (query.isLoading) return <p className="text-sm text-muted-foreground">Завантажую…</p>;
  if (query.isError || !query.data) {
    return <p className="text-sm text-destructive">Не вдалося завантажити дані про оцінку</p>;
  }
  const { consent, offer, autopilot } = query.data;
  return (
    <>
      <ConsentForm key={consent?.updated_at ?? "new"} tenantId={tenantId} consent={consent} />
      {(offer || autopilot) && (
        <AutopilotCard tenantId={tenantId} hasDeal={!!offer} autopilot={autopilot} />
      )}
    </>
  );
}

type Consent = {
  revoked_at: string | null;
  currency: string;
  monthly_fixed_costs_cents: number;
  monthly_ad_spend_cents: number;
  net_debt_cents: number;
};

function ConsentForm({ tenantId, consent }: { tenantId: string; consent: Consent | null }) {
  const qc = useQueryClient();
  const active = !!consent && !consent.revoked_at;
  const str = (c: number | undefined) => (c === undefined ? "" : String(c / 100));
  const [currency, setCurrency] = useState(consent?.currency ?? "UAH");
  const [fixed, setFixed] = useState(str(consent?.monthly_fixed_costs_cents));
  const [ads, setAds] = useState(str(consent?.monthly_ad_spend_cents));
  const [debt, setDebt] = useState(str(consent?.net_debt_cents));
  const [agreed, setAgreed] = useState(active);

  const save = useMutation({
    mutationFn: async (granted: boolean) => {
      if (!granted) {
        const { error } = await supabase.rpc("set_valuation_consent", {
          _tenant_id: tenantId,
          _granted: false,
        });
        if (error) throw error;
        return;
      }
      const fixedCents = parseMoneyToCents(fixed);
      const adsCents = parseMoneyToCents(ads);
      const debtCents = parseMoneyToCents(debt || "0", { negative: true });
      if (fixedCents === null || adsCents === null || debtCents === null) {
        throw new Error("Вкажіть суми цифрами. Якщо витрат немає, введіть 0.");
      }
      const { error } = await supabase.rpc("set_valuation_consent", {
        _tenant_id: tenantId,
        _granted: true,
        _currency: currency,
        _monthly_fixed_costs_cents: fixedCents,
        _monthly_ad_spend_cents: adsCents,
        _net_debt_cents: debtCents,
      });
      if (error) throw error;
    },
    onSuccess: (_, granted) => {
      toast.success(granted ? "Згоду збережено" : "Згоду відкликано, оцінки видалено");
      void qc.invalidateQueries({ queryKey: ["business-valuation", tenantId] });
    },
    onError: (e) => toast.error(acquisitionError(e)),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Scale className="h-4 w-4 text-primary" /> Оцінка бізнесу
        </CardTitle>
        <CardDescription>
          Якщо ви розглядаєте продаж магазину або передачу його в управління, MARQ може оцінити його
          за вашими даними. Без вашої згоди оцінка не проводиться.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="val-currency">Валюта продажів</Label>
            <Select value={currency} onValueChange={setCurrency}>
              <SelectTrigger id="val-currency">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["UAH", "PLN", "EUR", "USD"].map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <MoneyField
            id="val-fixed"
            label="Постійні витрати на місяць"
            hint="Оренда, зарплати, сервіси"
            value={fixed}
            onChange={setFixed}
          />
          <MoneyField
            id="val-ads"
            label="Реклама на місяць"
            hint="Середнє за останній рік"
            value={ads}
            onChange={setAds}
          />
          <MoneyField
            id="val-debt"
            label="Борги мінус гроші на рахунках"
            hint="Від'ємне число, якщо грошей більше"
            value={debt}
            onChange={setDebt}
          />
        </div>
        <div className="flex items-start gap-2">
          <Checkbox
            id="val-agree"
            checked={agreed}
            onCheckedChange={(v) => setAgreed(v === true)}
            className="mt-0.5"
          />
          <Label htmlFor="val-agree" className="text-sm font-normal leading-snug">
            Дозволяю MARQ використати підсумкові дані про продажі, собівартість, відвідування та
            повторні покупки мого магазину, щоб оцінити його і, можливо, запропонувати викуп або
            управління. Я розумію, що MARQ зацікавлений у такій угоді. Згоду можна відкликати:
            оцінки й непідписані пропозиції буде видалено.
          </Label>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!agreed || save.isPending} onClick={() => save.mutate(true)}>
            {save.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            {active ? "Оновити дані" : "Дозволити оцінку"}
          </Button>
          {active && (
            <Button variant="outline" disabled={save.isPending} onClick={() => save.mutate(false)}>
              Відкликати згоду
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function MoneyField(props: {
  id: string;
  label: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input
        id={props.id}
        inputMode="decimal"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <p className="text-xs text-muted-foreground">{props.hint}</p>
    </div>
  );
}

type Autopilot = {
  is_active: boolean;
  daily_limit: number;
  stop_reason: string | null;
};

function AutopilotCard({
  tenantId,
  hasDeal,
  autopilot,
}: {
  tenantId: string;
  hasDeal: boolean;
  autopilot: Autopilot | null;
}) {
  const qc = useQueryClient();
  const active = autopilot?.is_active ?? false;
  const toggle = useMutation({
    mutationFn: async () => {
      const { error } = active
        ? await supabase.rpc("stop_store_autopilot", { _tenant_id: tenantId })
        : await supabase.rpc("activate_store_autopilot", { _tenant_id: tenantId });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success(active ? "Автопілот зупинено" : "Автопілот увімкнено");
      void qc.invalidateQueries({ queryKey: ["business-valuation", tenantId] });
    },
    onError: (e) => toast.error(acquisitionError(e)),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-primary" /> Автопілот: {active ? "увімкнено" : "вимкнено"}
        </CardTitle>
        <CardDescription>
          Угоду підписано. Після ввімкнення MARQ сам виконує дії із закупівель, цін, реклами та
          підтримки без кнопки «Так». Кожна дія є в журналі, її можна відкотити; уже надіслані
          повідомлення повернути неможливо. Дії без відкату чекатимуть на людину.
          {autopilot && ` Ліміт: ${autopilot.daily_limit} дій на добу.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {autopilot?.stop_reason && !active && (
          <p className="text-sm text-destructive">{stopReasonLabel(autopilot.stop_reason)}</p>
        )}
        <Button
          variant={active ? "destructive" : "default"}
          disabled={toggle.isPending || (!active && !hasDeal)}
          onClick={() => toggle.mutate()}
        >
          {toggle.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
          {active ? "Зупинити автопілот" : "Передати керування MARQ"}
        </Button>
      </CardContent>
    </Card>
  );
}
