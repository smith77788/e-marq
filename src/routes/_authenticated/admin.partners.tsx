/** Super admin: partner payout requests and partner status. */
import { useState } from "react";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import {
  formatCents,
  partnerErrorText,
  partnerKindLabel,
  PAYOUT_STATUS,
} from "@/lib/partners/money";

export const Route = createFileRoute("/_authenticated/admin/partners")({
  head: () => ({ meta: [{ title: "Партнери і виплати — MARQ" }] }),
  component: AdminPartnersPage,
});

type Payout = Database["public"]["Tables"]["partner_payouts"]["Row"] & {
  partners: { name: string; contact_email: string } | null;
};
type Step = "approve" | "reject" | "paid";

const LIMIT = 200;

function AdminPartnersPage() {
  const { isSuperAdmin, loading } = useAuth();
  if (loading) return <Skeleton className="h-48" />;
  if (!isSuperAdmin) return <Navigate to="/brand" />;
  return (
    <div className="space-y-8">
      <h1 className="text-2xl font-bold tracking-tight">Партнери і виплати</h1>
      <PayoutQueue />
      <PartnerList />
    </div>
  );
}

function PayoutQueue() {
  const [active, setActive] = useState<{ payout: Payout; step: Step } | null>(null);
  const payouts = useQuery({
    queryKey: ["admin-partner-payouts"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("partner_payouts")
        .select("*, partners(name, contact_email)")
        .order("requested_at", { ascending: false })
        .limit(LIMIT);
      if (error) throw error;
      return data as Payout[];
    },
  });

  if (payouts.isPending) return <Skeleton className="h-40 w-full" />;
  if (payouts.isError) return <LoadError onRetry={() => void payouts.refetch()} />;
  const open = payouts.data.filter((p) => p.status === "requested" || p.status === "approved");
  const closed = payouts.data.filter((p) => !open.includes(p));

  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">Заявки на виплату</h2>
      {open.length === 0 ? (
        <p className="text-sm text-muted-foreground">Нових заявок немає.</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {open.map((p) => (
            <Card key={p.id}>
              <CardHeader>
                <div className="flex items-center justify-between gap-3">
                  <CardTitle className="tabular-nums">
                    {formatCents(p.amount_cents, p.currency)}
                  </CardTitle>
                  <Badge variant={p.status === "approved" ? "default" : "outline"}>
                    {PAYOUT_STATUS[p.status]}
                  </Badge>
                </div>
                <CardDescription>
                  {p.partners?.name} · {p.partners?.contact_email} ·{" "}
                  {new Date(p.requested_at).toLocaleString("uk-UA")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Отримувач</dt>
                  <dd>{p.recipient_name}</dd>
                  <dt className="text-muted-foreground">IBAN</dt>
                  <dd className="break-all font-mono">{p.iban}</dd>
                  {p.tax_id && (
                    <>
                      <dt className="text-muted-foreground">ІПН / ЄДРПОУ</dt>
                      <dd className="font-mono">{p.tax_id}</dd>
                    </>
                  )}
                </dl>
                <div className="flex flex-wrap gap-2">
                  {p.status === "requested" ? (
                    <Button size="sm" onClick={() => setActive({ payout: p, step: "approve" })}>
                      Схвалити
                    </Button>
                  ) : (
                    <Button size="sm" onClick={() => setActive({ payout: p, step: "paid" })}>
                      Позначити виплаченою
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setActive({ payout: p, step: "reject" })}
                  >
                    Відхилити
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {closed.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Дата</TableHead>
              <TableHead>Партнер</TableHead>
              <TableHead className="text-right">Сума</TableHead>
              <TableHead>Статус</TableHead>
              <TableHead>Платіж або причина</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {closed.map((p) => (
              <TableRow key={p.id}>
                <TableCell>{new Date(p.requested_at).toLocaleDateString("uk-UA")}</TableCell>
                <TableCell>{p.partners?.name}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatCents(p.amount_cents, p.currency)}
                </TableCell>
                <TableCell>{PAYOUT_STATUS[p.status] ?? p.status}</TableCell>
                <TableCell>{p.payment_reference ?? p.admin_note}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {active && (
        <StepDialog
          key={active.payout.id + active.step}
          payout={active.payout}
          step={active.step}
          onClose={() => setActive(null)}
        />
      )}
    </section>
  );
}

const STEP_TEXT: Record<Step, { title: string; body: string; field: string; action: string }> = {
  approve: {
    title: "Схвалити виплату",
    body: "Після схвалення переказуйте кошти зі свого банку, а потім позначте заявку виплаченою.",
    field: "Коментар для партнера (необовʼязково)",
    action: "Схвалити",
  },
  reject: {
    title: "Відхилити виплату",
    body: "Сума повернеться на баланс партнера.",
    field: "Причина, її побачить партнер",
    action: "Відхилити",
  },
  paid: {
    title: "Позначити виплаченою",
    body: "Підтверджуйте лише після переказу в банку. Скасувати цей крок не можна.",
    field: "Номер платіжного доручення",
    action: "Кошти переказано",
  },
};

function StepDialog({
  payout,
  step,
  onClose,
}: {
  payout: Payout;
  step: Step;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [value, setValue] = useState("");
  const text = STEP_TEXT[step];
  const run = useMutation({
    mutationFn: async () => {
      const { error } =
        step === "paid"
          ? await supabase.rpc("admin_mark_partner_payout_paid", {
              _payout_id: payout.id,
              _payment_reference: value,
            })
          : await supabase.rpc("admin_review_partner_payout", {
              _payout_id: payout.id,
              _approve: step === "approve",
              _note: value.trim() || undefined,
            });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Статус заявки змінено");
      onClose();
    },
    onError: (e) => toast.error(partnerErrorText(e)),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["admin-partner-payouts"] }),
  });

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {text.title}: {formatCents(payout.amount_cents, payout.currency)}
          </DialogTitle>
          <DialogDescription>{text.body}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="step-value">{text.field}</Label>
          <Input
            id="step-value"
            maxLength={300}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Закрити
          </Button>
          <Button
            variant={step === "reject" ? "destructive" : "default"}
            disabled={run.isPending || (step !== "approve" && !value.trim())}
            onClick={() => run.mutate()}
          >
            {text.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PartnerList() {
  const qc = useQueryClient();
  const partners = useQuery({
    queryKey: ["admin-partners"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("partners")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(LIMIT);
      if (error) throw error;
      return data;
    },
  });
  const setStatus = useMutation({
    mutationFn: async (input: { id: string; status: "active" | "suspended" }) => {
      const { error } = await supabase.rpc("admin_set_partner_status", {
        _partner_id: input.id,
        _status: input.status,
      });
      if (error) throw error;
    },
    onSuccess: () => toast.success("Статус партнера змінено"),
    onError: (e) => toast.error(partnerErrorText(e)),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["admin-partners"] }),
  });

  if (partners.isPending) return <Skeleton className="h-40 w-full" />;
  if (partners.isError) return <LoadError onRetry={() => void partners.refetch()} />;

  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">Партнери</h2>
      {partners.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ще ніхто не зареєструвався.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Партнер</TableHead>
              <TableHead>Тип</TableHead>
              <TableHead>Контакт</TableHead>
              <TableHead className="text-right">Комісія</TableHead>
              <TableHead className="text-right">Статус</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {partners.data.map((p) => (
              <TableRow key={p.id}>
                <TableCell className="font-medium">{p.name}</TableCell>
                <TableCell>{partnerKindLabel(p.kind)}</TableCell>
                <TableCell>{p.contact_email}</TableCell>
                <TableCell className="text-right tabular-nums">{p.commission_bps / 100}%</TableCell>
                <TableCell className="text-right">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={setStatus.isPending}
                    onClick={() =>
                      setStatus.mutate({
                        id: p.id,
                        status: p.status === "active" ? "suspended" : "active",
                      })
                    }
                  >
                    {p.status === "active" ? "Призупинити" : "Відновити"}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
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
