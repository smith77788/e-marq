/** Made-to-measure production: workshops, new jobs, approvals and part checks. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { supabase } from "@/integrations/supabase/client";
import { explain, STATUS_LABEL } from "@/lib/production/labels";
import { ONLINE_WINDOW_MS } from "@/lib/production/nodes";
import { FootMeasuresSchema, MATERIALS } from "@/lib/production/schemas";

const SELECT = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";
const FILES = [
  ["model.stl", "Модель STL"],
  ["program.gcode", "Програма G-code"],
  ["cover.dxf", "Викрійка DXF"],
] as const;
const MEASURES = [
  ["lengthMm", "Довжина стопи"],
  ["ballWidthMm", "Ширина спереду"],
  ["heelWidthMm", "Ширина п’яти"],
  ["archHeightMm", "Висота склепіння"],
] as const;

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const res = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${data.session?.access_token ?? ""}`,
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      issues?: { message: string }[];
    } | null;
    const issue = body?.issues?.map((i) => explain(i.message)).find((t) => /[а-яі]/i.test(t));
    throw new Error(issue ?? explain(body?.error ?? "Сервер не відповів. Спробуйте ще раз."));
  }
  return res;
}
const post = (path: string, body: unknown, method = "POST") =>
  call(path, { method, body: JSON.stringify(body) });

function useProduction(tenantId: string) {
  return useQuery({
    queryKey: ["production", tenantId],
    refetchInterval: 30_000,
    queryFn: async () => {
      const [nodes, jobs, orders] = await Promise.all([
        supabase
          .from("production_nodes")
          .select("id, name, country, city, is_active, public_key, last_seen_at")
          .eq("tenant_id", tenantId)
          .order("created_at"),
        supabase
          .from("production_jobs")
          .select(
            "id, order_id, side, status, waiting_for, node_id, proposal_id, estimate, inspection, failure_reason, created_at",
          )
          .eq("tenant_id", tenantId)
          .order("created_at", { ascending: false })
          .limit(50),
        supabase
          .from("orders")
          .select("id, status, created_at, order_items(id, product_name)")
          .eq("tenant_id", tenantId)
          .in("status", ["paid", "pending"])
          .order("created_at", { ascending: false })
          .limit(50),
      ]);
      const error = nodes.error ?? jobs.error ?? orders.error;
      if (error) throw new Error(error.message);
      return { nodes: nodes.data ?? [], jobs: jobs.data ?? [], orders: orders.data ?? [] };
    },
  });
}
type Data = NonNullable<ReturnType<typeof useProduction>["data"]>;
type Job = Data["jobs"][number];

function useAction<T>(tenantId: string, run: (input: T) => Promise<unknown>, done: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => toast.success(done),
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => client.invalidateQueries({ queryKey: ["production", tenantId] }),
  });
}

export function ProductionPanel({ tenantId }: { tenantId: string }) {
  const { data, error, isLoading } = useProduction(tenantId);
  if (isLoading) return <Skeleton className="h-64 w-full" />;
  if (error || !data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Не вдалося завантажити виробництво</CardTitle>
          <CardDescription>{error?.message}</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  return (
    <div className="space-y-6">
      <Jobs tenantId={tenantId} data={data} />
      <NewJob tenantId={tenantId} orders={data.orders} />
      <Nodes tenantId={tenantId} nodes={data.nodes} />
    </div>
  );
}

function Jobs({ tenantId, data }: { tenantId: string; data: Data }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Завдання</CardTitle>
        <CardDescription>Майстерня отримує файл лише після вашого «Так».</CardDescription>
      </CardHeader>
      <CardContent>
        {data.jobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">Завдань ще немає. Створіть перше нижче.</p>
        ) : (
          <ul className="divide-y">
            {data.jobs.map((job) => (
              <JobRow
                key={job.id}
                tenantId={tenantId}
                job={job}
                node={data.nodes.find((n) => n.id === job.node_id)?.name}
              />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function num(source: unknown, key: string): number | null {
  if (typeof source !== "object" || source === null) return null;
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "number" ? value : null;
}

function JobRow({ tenantId, job, node }: { tenantId: string; job: Job; node?: string }) {
  const sweep = () => post("/hooks/agents/production-dispatch", { tenant_id: tenantId });
  const decide = useAction(
    tenantId,
    async (approve: boolean) => {
      if (!job.proposal_id) return;
      const { error } = await supabase.rpc("review_agent_proposal", {
        _proposal_id: job.proposal_id,
        _approve: approve,
      });
      if (error) throw new Error(explain(error.message));
      await sweep();
    },
    "Рішення збережено",
  );
  const recall = useAction(
    tenantId,
    async () => {
      if (!job.proposal_id) return;
      const { error } = await supabase.rpc("request_proposal_rollback", {
        _proposal_id: job.proposal_id,
      });
      if (error) throw new Error(explain(error.message));
      const res = (await (await sweep()).json()) as { recalled?: number };
      if (!res.recalled) throw new Error(explain("production_already_started"));
    },
    "Завдання відкликано",
  );
  const review = useAction(
    tenantId,
    async (accept: boolean) => {
      const { error } = await supabase.rpc("review_production_part", {
        _job_id: job.id,
        _accept: accept,
      });
      if (error) throw new Error(explain(error.message));
    },
    "Рішення збережено",
  );
  const download = useMutation({
    mutationFn: async (kind: string) => {
      const blob = await (await call(`/api/production/jobs/${job.id}/files/${kind}`)).blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${job.side}-${job.id.slice(0, 8)}-${kind}`;
      a.click();
      URL.revokeObjectURL(url);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const busy = decide.isPending || recall.isPending || review.isPending;
  const minutes = num(job.estimate, "minutes");
  const deviation = num(job.inspection, "maxDeviationMm");
  const thickness = num(job.inspection, "thicknessDifferenceMm");
  const open = job.status === "WAITING_APPROVAL" || job.status === "OFFERED";

  return (
    <li className="space-y-2 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Стелька, {job.side === "left" ? "ліва" : "права"}</span>
        <span className="text-sm text-muted-foreground">замовлення {job.order_id.slice(0, 8)}</span>
        <Badge variant={job.status === "FAILED" ? "destructive" : "secondary"}>
          {STATUS_LABEL[job.status]}
        </Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        {explain(job.waiting_for ?? job.failure_reason)}
        {open &&
          minutes !== null &&
          `${node ? `${node}. ` : ""}Друк приблизно ${Math.floor(minutes / 60)} год ${minutes % 60} хв, ${num(job.estimate, "grams")} г матеріалу.`}
        {deviation !== null &&
          ` Найбільше відхилення контуру ${deviation.toFixed(1)} мм, товщини ${Math.abs(thickness ?? 0).toFixed(1)} мм.`}
      </p>
      <div className="flex flex-wrap gap-2">
        {job.status === "WAITING_APPROVAL" && (
          <>
            <Button size="sm" disabled={busy} onClick={() => decide.mutate(true)}>
              Так, виготовити
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => decide.mutate(false)}
            >
              Ні
            </Button>
          </>
        )}
        {job.status === "OFFERED" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => recall.mutate(undefined)}
          >
            Відкликати
          </Button>
        )}
        {job.status === "NEEDS_REVIEW" && (
          <>
            <Button size="sm" disabled={busy} onClick={() => review.mutate(true)}>
              Прийняти виріб
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => review.mutate(false)}
            >
              Забракувати
            </Button>
          </>
        )}
        {open &&
          FILES.map(([kind, label]) => (
            <Button
              key={kind}
              size="sm"
              variant="ghost"
              disabled={download.isPending}
              onClick={() => download.mutate(kind)}
            >
              {label}
            </Button>
          ))}
      </div>
    </li>
  );
}

function NewJob({ tenantId, orders }: { tenantId: string; orders: Data["orders"] }) {
  const [consent, setConsent] = useState(false);
  const [sides, setSides] = useState({ left: true, right: true });
  const create = useAction(
    tenantId,
    (body: unknown) => post("/api/production/jobs", body),
    "Завдання створено",
  );
  const items = orders.flatMap((o) => o.order_items.map((i) => ({ ...i, order: o })));

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const feet = [];
    for (const side of ["left", "right"] as const) {
      if (!sides[side]) continue;
      const values = Object.fromEntries(
        MEASURES.map(([key]) => [key, Number(String(f.get(`${side}.${key}`)).replace(",", "."))]),
      );
      const foot = FootMeasuresSchema.safeParse({ side, ...values });
      if (!foot.success) {
        const message = foot.error.issues
          .map((i) => explain(i.message))
          .find((t) => /[а-яі]/i.test(t));
        toast.error(message ?? "Перевірте мірки. Вони мають бути в міліметрах.");
        return;
      }
      feet.push(foot.data);
    }
    if (feet.length === 0) return void toast.error("Оберіть хоча б одну стопу.");
    create.mutate(
      {
        tenantId,
        orderItemId: f.get("item"),
        material: f.get("material"),
        feet,
        consent: { given: consent, method: f.get("method") },
      },
      {
        onSuccess: () => {
          form.reset();
          setConsent(false);
        },
      },
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Нова стелька за мірками</CardTitle>
        <CardDescription>
          Мірки в міліметрах. Ми видаляємо їх, щойно завдання завершено. Це стелька для комфорту, не
          медичний виріб.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Немає нових чи оплачених замовлень.</p>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="item">Позиція замовлення</Label>
                <select id="item" name="item" required className={SELECT}>
                  {items.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.product_name}, {i.order.id.slice(0, 8)}
                      {i.order.status === "paid" ? "" : " (не оплачено)"}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="material">Матеріал</Label>
                <select id="material" name="material" className={SELECT}>
                  {Object.entries(MATERIALS).map(([id, m]) => (
                    <option key={id} value={id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid gap-6 sm:grid-cols-2">
              {(["left", "right"] as const).map((side) => (
                <fieldset key={side} className="space-y-3 rounded-md border p-4">
                  <legend className="px-1">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <Checkbox
                        checked={sides[side]}
                        onCheckedChange={(v) => setSides({ ...sides, [side]: v === true })}
                      />
                      {side === "left" ? "Ліва стопа" : "Права стопа"}
                    </label>
                  </legend>
                  {sides[side] &&
                    MEASURES.map(([key, label]) => (
                      <div key={key} className="flex items-center justify-between gap-3">
                        <Label htmlFor={`${side}.${key}`} className="font-normal">
                          {label}
                        </Label>
                        <Input
                          id={`${side}.${key}`}
                          name={`${side}.${key}`}
                          required
                          inputMode="decimal"
                          className="w-24"
                        />
                      </div>
                    ))}
                </fieldset>
              ))}
            </div>
            <div className="space-y-3">
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  className="mt-0.5"
                  checked={consent}
                  onCheckedChange={(v) => setConsent(v === true)}
                />
                Покупець погодився, щоб ми використали мірки його стоп для виготовлення цього
                замовлення.
              </label>
              <div className="max-w-xs space-y-1">
                <Label htmlFor="method">Як отримано згоду</Label>
                <select id="method" name="method" className={SELECT}>
                  <option value="written">Письмово</option>
                  <option value="online">Онлайн</option>
                  <option value="in_person">Особисто в магазині</option>
                </select>
              </div>
            </div>
            <Button type="submit" disabled={!consent || create.isPending}>
              {create.isPending ? "Розраховуємо…" : "Створити завдання"}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

function Nodes({ tenantId, nodes }: { tenantId: string; nodes: Data["nodes"] }) {
  const [token, setToken] = useState<string | null>(null);
  const add = useAction(
    tenantId,
    async (body: unknown) => {
      const res = (await (await post("/api/production/nodes", body)).json()) as { token: string };
      setToken(res.token);
    },
    "Майстерню додано",
  );
  const toggle = useAction(
    tenantId,
    (n: Data["nodes"][number]) =>
      post("/api/production/nodes", { tenantId, nodeId: n.id, isActive: !n.is_active }, "PATCH"),
    "Збережено",
  );

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const n = (key: string) => Number(f.get(key));
    add.mutate(
      {
        tenantId,
        name: f.get("name"),
        country: f.get("country"),
        city: f.get("city"),
        machine: {
          bedXMm: n("bedXMm"),
          bedYMm: n("bedYMm"),
          maxZMm: n("maxZMm"),
          nozzleMm: n("nozzleMm"),
          maxNozzleTempC: n("maxNozzleTempC"),
          maxBedTempC: n("maxBedTempC"),
          materials: ["TPU_95A"],
        },
      },
      { onSuccess: () => form.reset() },
    );
  };
  const state = (n: Data["nodes"][number]) => {
    if (!n.is_active) return "вимкнено";
    if (!n.public_key || !n.last_seen_at) return "ще не підключилась";
    return Date.now() - Date.parse(n.last_seen_at) <= ONLINE_WINDOW_MS
      ? "на зв’язку"
      : "не на зв’язку";
  };
  const field = (name: string, label: string, props: React.ComponentProps<typeof Input> = {}) => (
    <div className="space-y-1">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} required {...props} />
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>Майстерні</CardTitle>
        <CardDescription>
          Верстат має підтримувати TPU. Для дорослої стельки зазвичай потрібен стіл від 300 мм.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {nodes.length > 0 && (
          <ul className="divide-y">
            {nodes.map((n) => (
              <li
                key={n.id}
                className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
              >
                <span>
                  <span className="font-medium">{n.name}</span>, {n.city}, {n.country}: {state(n)}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate(n)}
                >
                  {n.is_active ? "Вимкнути" : "Увімкнути"}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {token && (
          <div className="space-y-2 rounded-md border p-4 text-sm">
            <p className="font-medium">
              Ключ майстерні. Збережіть його зараз: ми більше його не покажемо.
            </p>
            <code className="block break-all rounded bg-muted p-2">{token}</code>
            <Button size="sm" variant="outline" onClick={() => setToken(null)}>
              Ключ збережено
            </Button>
          </div>
        )}
        <form onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            {field("name", "Назва")}
            {field("city", "Місто")}
            {field("country", "Країна (код)", {
              defaultValue: "UA",
              maxLength: 2,
              pattern: "[A-Za-z]{2}",
            })}
            {field("bedXMm", "Стіл, ширина, мм", { type: "number", min: 100, max: 1000 })}
            {field("bedYMm", "Стіл, глибина, мм", { type: "number", min: 100, max: 1000 })}
            {field("maxZMm", "Висота друку, мм", { type: "number", min: 50, max: 1000 })}
            <div className="space-y-1">
              <Label htmlFor="nozzleMm">Сопло, мм</Label>
              <select id="nozzleMm" name="nozzleMm" defaultValue="0.6" className={SELECT}>
                <option>0.4</option>
                <option>0.6</option>
                <option>0.8</option>
              </select>
            </div>
            {field("maxNozzleTempC", "Макс. температура сопла, °C", {
              type: "number",
              min: 180,
              max: 500,
            })}
            {field("maxBedTempC", "Макс. температура стола, °C", {
              type: "number",
              min: 0,
              max: 150,
            })}
          </div>
          <Button type="submit" variant="outline" disabled={add.isPending}>
            Додати майстерню
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
