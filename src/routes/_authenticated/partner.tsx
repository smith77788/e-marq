/**
 * /partner: cabinet of an agency, media buyer or integrator. Registration, the
 * referral link, client stores, commission ledger, balance and payout requests.
 * Every figure comes from the database; nothing is added up in the browser.
 */
import { useState, type FormEvent } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAuth } from "@/hooks/useAuth";
import { useTenantContext } from "@/hooks/useTenantContext";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import {
  formatCents,
  isValidIban,
  PARTNER_KINDS,
  parseAmountToCents,
  partnerErrorText,
  partnerKindLabel,
  PAYOUT_STATUS,
} from "@/lib/partners/money";

export const Route = createFileRoute("/_authenticated/partner")({
  head: () => ({ meta: [{ title: "Партнерський кабінет — MARQ" }] }),
  component: PartnerPage,
});

type Partner = Database["public"]["Tables"]["partners"]["Row"];
type Balance = Database["public"]["Functions"]["get_partner_balances"]["Returns"][number];

const LEDGER_LIMIT = 100;
const date = (iso: string) => new Date(iso).toLocaleDateString("uk-UA");

function PartnerPage() {
  const { user } = useAuth();
  const partner = useQuery({
    queryKey: ["partner", user?.id],
    enabled: !!user,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("partners")
        .select("*")
        .eq("user_id", user?.id ?? "")
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  if (partner.isPending) return <Skeleton className="h-64 w-full" />;
  if (partner.isError) return <LoadError onRetry={() => void partner.refetch()} />;
  return partner.data ? (
    <Cabinet partner={partner.data} />
  ) : (
    <Registration defaultEmail={user?.email ?? ""} />
  );
}

function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-destructive">
      Не вдалося завантажити дані.
      <Button size="sm" variant="outline" onClick={onRetry}>
        Спробувати ще раз
      </Button>
    </div>
  );
}

function Registration({ defaultEmail }: { defaultEmail: string }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<string>("agency");
  const [name, setName] = useState("");
  const [email, setEmail] = useState(defaultEmail);
  const [website, setWebsite] = useState("");

  const register = useMutation({
    mutationFn: async () => {
      const site = website.trim();
      const { error } = await supabase.rpc("register_partner", {
        _kind: kind,
        _name: name,
        _contact_email: email,
        _website: site ? (/^https?:\/\//i.test(site) ? site : `https://${site}`) : undefined,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Партнерський кабінет відкрито");
      void qc.invalidateQueries({ queryKey: ["partner"] });
    },
    onError: (e) => toast.error(partnerErrorText(e)),
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    register.mutate();
  }

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Станьте партнером MARQ</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Підключайте магазини клієнтів і отримуйте 30% з кожної їхньої оплати, поки вони
          користуються MARQ. Якщо клієнту повертають гроші, комісія з цієї оплати списується.
        </p>
      </div>
      <Card>
        <CardContent className="pt-6">
          <form onSubmit={onSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="kind">Хто ви</Label>
              <Select value={kind} onValueChange={setKind}>
                <SelectTrigger id="kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PARTNER_KINDS).map(([id, label]) => (
                    <SelectItem key={id} value={id}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="name">Назва або імʼя</Label>
              <Input
                id="name"
                required
                minLength={2}
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">Клієнти побачать її у запрошенні.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="email">Контактний e-mail</Label>
              <Input
                id="email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="website">Сайт (необовʼязково)</Label>
              <Input
                id="website"
                maxLength={280}
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={register.isPending}>
              {register.isPending ? "Реєструємо…" : "Відкрити кабінет"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function Cabinet({ partner }: { partner: Partner }) {
  const suspended = partner.status !== "active";
  const balances = useQuery({
    queryKey: ["partner-balances", partner.id],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_partner_balances");
      if (error) throw error;
      return data;
    },
  });

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold tracking-tight">{partner.name}</h1>
        <Badge variant="outline">{partnerKindLabel(partner.kind)}</Badge>
        {suspended && <Badge variant="destructive">Призупинено</Badge>}
      </div>
      {suspended && (
        <p className="text-sm text-destructive">
          Посилання й виплати вимкнено. Комісія за підключеними магазинами далі нараховується.
          Зверніться до підтримки MARQ.
        </p>
      )}

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Баланс</h2>
        {balances.isPending ? (
          <Skeleton className="h-28 w-full" />
        ) : balances.isError ? (
          <LoadError onRetry={() => void balances.refetch()} />
        ) : balances.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Нарахувань ще немає. Перше зʼявиться після першої оплати підключеного магазину.
          </p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {balances.data.map((b) => (
              <BalanceCard key={b.currency} balance={b} disabled={suspended} />
            ))}
          </div>
        )}
      </section>

      {!suspended && <ReferralLink partnerId={partner.id} rate={partner.commission_bps / 100} />}
      <Clients partnerId={partner.id} />
      <Payouts partnerId={partner.id} />
      <Ledger partnerId={partner.id} />
    </div>
  );
}

function BalanceCard({ balance, disabled }: { balance: Balance; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const money = (cents: number) => formatCents(cents, balance.currency);
  return (
    <Card>
      <CardContent className="flex flex-wrap items-end justify-between gap-4 pt-6">
        <div>
          <p className="text-sm text-muted-foreground">Доступно до виведення</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">
            {money(balance.available_cents)}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            Нараховано {money(balance.earned_cents)} · у заявках {money(balance.reserved_cents)} ·
            виплачено {money(balance.paid_cents)}
          </p>
          {balance.available_cents < 0 && (
            <p className="mt-2 text-xs text-destructive">
              Клієнту повернули оплату. Мінус закриється з наступних нарахувань.
            </p>
          )}
        </div>
        <Button onClick={() => setOpen(true)} disabled={disabled || balance.available_cents <= 0}>
          Вивести
        </Button>
        {open && <PayoutDialog balance={balance} onClose={() => setOpen(false)} />}
      </CardContent>
    </Card>
  );
}

function PayoutDialog({ balance, onClose }: { balance: Balance; onClose: () => void }) {
  const qc = useQueryClient();
  const [amount, setAmount] = useState((balance.available_cents / 100).toFixed(2));
  const [recipient, setRecipient] = useState("");
  const [iban, setIban] = useState("");
  const [taxId, setTaxId] = useState("");

  const cents = parseAmountToCents(amount);
  const amountError =
    cents === null
      ? "Вкажіть суму, наприклад 1500,00."
      : cents > balance.available_cents
        ? "Сума більша за доступний баланс."
        : null;
  const ibanError =
    iban && !isValidIban(iban) ? "IBAN містить помилку. Перевірте номер рахунку." : null;

  const request = useMutation({
    mutationFn: async () => {
      if (cents === null) throw new Error("invalid_amount");
      const { error } = await supabase.rpc("request_partner_payout", {
        _amount_cents: cents,
        _currency: balance.currency,
        _recipient_name: recipient,
        _iban: iban,
        _tax_id: taxId.trim() || undefined,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Заявку на виплату надіслано");
      void qc.invalidateQueries({ queryKey: ["partner-balances"] });
      void qc.invalidateQueries({ queryKey: ["partner-payouts"] });
      onClose();
    },
    onError: (e) => toast.error(partnerErrorText(e)),
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!amountError && !ibanError) request.mutate();
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <form onSubmit={onSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Заявка на виплату</DialogTitle>
            <DialogDescription>
              Команда MARQ перевіряє заявку й переказує кошти на ваш рахунок.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="amount">Сума, {balance.currency}</Label>
            <Input
              id="amount"
              inputMode="decimal"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-invalid={!!amountError}
            />
            {amountError && <p className="text-xs text-destructive">{amountError}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="recipient">Отримувач</Label>
            <Input
              id="recipient"
              required
              minLength={2}
              maxLength={200}
              placeholder="ФОП або назва компанії"
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="iban">IBAN</Label>
            <Input
              id="iban"
              required
              className="font-mono"
              value={iban}
              onChange={(e) => setIban(e.target.value)}
              aria-invalid={!!ibanError}
            />
            {ibanError && <p className="text-xs text-destructive">{ibanError}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="tax">ІПН або ЄДРПОУ (необовʼязково)</Label>
            <Input
              id="tax"
              maxLength={20}
              value={taxId}
              onChange={(e) => setTaxId(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Закрити
            </Button>
            <Button type="submit" disabled={request.isPending || !!amountError || !!ibanError}>
              {request.isPending ? "Надсилаємо…" : "Подати заявку"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReferralLink({ partnerId, rate }: { partnerId: string; rate: number }) {
  const code = useQuery({
    queryKey: ["partner-code", partnerId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("referral_codes")
        .select("code")
        .eq("partner_id", partnerId)
        .eq("is_active", true)
        .maybeSingle();
      if (error) throw error;
      return data?.code ?? null;
    },
  });
  const url = code.data ? `${window.location.origin}/r/${code.data}` : "";

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Посилання скопійовано");
    } catch {
      toast.error("Не вдалося скопіювати. Виділіть посилання вручну.");
    }
  }

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Підключити магазин клієнта</h2>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Надішліть клієнту це посилання. Він створить магазин або підключить наявний і сам вирішить,
        який доступ вам дати. З кожної його оплати ви отримуєте {rate}%.
      </p>
      {code.isPending ? (
        <Skeleton className="h-9 max-w-xl" />
      ) : code.isError || !url ? (
        <LoadError onRetry={() => void code.refetch()} />
      ) : (
        <div className="flex max-w-xl gap-2">
          <Input
            readOnly
            value={url}
            aria-label="Партнерське посилання"
            className="font-mono text-sm"
          />
          <Button onClick={() => void copy()}>
            <Copy className="mr-2 h-4 w-4" />
            Копіювати
          </Button>
        </div>
      )}
    </section>
  );
}

function Clients({ partnerId }: { partnerId: string }) {
  const navigate = useNavigate();
  const { setCurrentTenantId } = useTenantContext();
  const clients = useQuery({
    queryKey: ["partner-clients", partnerId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_partner_clients");
      if (error) throw error;
      return data;
    },
  });

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Магазини клієнтів</h2>
      {clients.isPending ? (
        <Skeleton className="h-32 w-full" />
      ) : clients.isError ? (
        <LoadError onRetry={() => void clients.refetch()} />
      ) : clients.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Ще жодного магазину не підключено за вашим посиланням.
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Магазин</TableHead>
              <TableHead>Тариф</TableHead>
              <TableHead>Підключено</TableHead>
              <TableHead className="text-right">Ваша комісія</TableHead>
              <TableHead className="text-right">Доступ</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {clients.data.map((c) => {
              const earned = Object.entries((c.earned ?? {}) as Record<string, number>);
              return (
                <TableRow key={c.tenant_id}>
                  <TableCell className="font-medium">{c.tenant_name}</TableCell>
                  <TableCell>{c.plan_name ?? "Без тарифу"}</TableCell>
                  <TableCell>{date(c.connected_at)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {earned.length === 0
                      ? "Оплат ще не було"
                      : earned.map(([cur, cents]) => (
                          <div key={cur}>{formatCents(cents, cur)}</div>
                        ))}
                  </TableCell>
                  <TableCell className="text-right">
                    {c.access_role ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setCurrentTenantId(c.tenant_id);
                          void navigate({ to: "/brand", search: { tenant: c.tenant_id } });
                        }}
                      >
                        <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                        Відкрити
                      </Button>
                    ) : (
                      <span className="text-sm text-muted-foreground">Власник не відкрив</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

function Payouts({ partnerId }: { partnerId: string }) {
  const qc = useQueryClient();
  const payouts = useQuery({
    queryKey: ["partner-payouts", partnerId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("partner_payouts")
        .select("*")
        .eq("partner_id", partnerId)
        .order("requested_at", { ascending: false })
        .limit(LEDGER_LIMIT);
      if (error) throw error;
      return data;
    },
  });
  const cancel = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.rpc("cancel_partner_payout", { _payout_id: id });
      if (error) throw error;
    },
    onSuccess: () => toast.success("Заявку скасовано"),
    onError: (e) => toast.error(partnerErrorText(e)),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["partner-balances"] });
      void qc.invalidateQueries({ queryKey: ["partner-payouts"] });
    },
  });

  if (payouts.isPending) return <Skeleton className="h-24 w-full" />;
  if (payouts.isError) return <LoadError onRetry={() => void payouts.refetch()} />;
  if (payouts.data.length === 0) return null;

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Заявки на виплату</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Дата</TableHead>
            <TableHead className="text-right">Сума</TableHead>
            <TableHead>Рахунок</TableHead>
            <TableHead>Статус</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {payouts.data.map((p) => (
            <TableRow key={p.id}>
              <TableCell>{date(p.requested_at)}</TableCell>
              <TableCell className="text-right tabular-nums">
                {formatCents(p.amount_cents, p.currency)}
              </TableCell>
              <TableCell className="font-mono text-xs">…{p.iban.slice(-4)}</TableCell>
              <TableCell>
                {PAYOUT_STATUS[p.status] ?? p.status}
                {p.payment_reference && (
                  <p className="text-xs text-muted-foreground">Платіж {p.payment_reference}</p>
                )}
                {p.admin_note && <p className="text-xs text-muted-foreground">{p.admin_note}</p>}
              </TableCell>
              <TableCell className="text-right">
                {p.status === "requested" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={cancel.isPending}
                    onClick={() => cancel.mutate(p.id)}
                  >
                    Скасувати
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function Ledger({ partnerId }: { partnerId: string }) {
  const ledger = useQuery({
    queryKey: ["partner-commissions", partnerId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("partner_commissions")
        .select("*")
        .eq("partner_id", partnerId)
        .order("created_at", { ascending: false })
        .limit(LEDGER_LIMIT);
      if (error) throw error;
      return data;
    },
  });

  if (ledger.isPending) return <Skeleton className="h-24 w-full" />;
  if (ledger.isError) return <LoadError onRetry={() => void ledger.refetch()} />;
  if (ledger.data.length === 0) return null;

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Нарахування</h2>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Дата</TableHead>
            <TableHead>Магазин</TableHead>
            <TableHead>За що</TableHead>
            <TableHead className="text-right">Оплата клієнта</TableHead>
            <TableHead className="text-right">Комісія</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {ledger.data.map((e) => (
            <TableRow key={e.id}>
              <TableCell>{date(e.created_at)}</TableCell>
              <TableCell>{e.tenant_name}</TableCell>
              <TableCell>
                {e.entry_type === "reversal" ? "Повернення: " : ""}
                {e.source_kind === "topup" ? "докупівля AI-кредитів" : "тариф"}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {formatCents(e.payment_amount_cents, e.currency)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {formatCents(e.amount_cents, e.currency)}
                <span className="ml-1 text-xs text-muted-foreground">({e.rate_bps / 100}%)</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {ledger.data.length === LEDGER_LIMIT && (
        <p className="text-xs text-muted-foreground">Показано останні {LEDGER_LIMIT} записів.</p>
      )}
    </section>
  );
}
