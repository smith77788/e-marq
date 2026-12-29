/**
 * /brand/ai-storefront — what outside AI assistants may see and do in this shop:
 * catalogue, orders, the personal discount limit, and where parcels ship from.
 */
import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useTenantContext } from "@/hooks/useTenantContext";
import { supabase } from "@/integrations/supabase/client";
import { shopLinks } from "@/lib/ai-catalog/model";
import { searchCities, type NPCity } from "@/lib/shipping/novaPoshta";

export const Route = createFileRoute("/_authenticated/brand/ai-storefront")({
  head: () => ({ meta: [{ title: "Продажі через ШІ — MARQ" }] }),
  component: AiStorefrontPage,
});

type Settings = {
  catalog_enabled: boolean;
  ordering_enabled: boolean;
  max_discount_pct: number;
  offer_minutes: number;
  handling_days: number;
  sender_city_ref: string | null;
  sender_city_name: string | null;
};

/** The same values the database uses while the owner has saved nothing. */
const DEFAULTS: Settings = {
  catalog_enabled: true,
  ordering_enabled: true,
  max_discount_pct: 0,
  offer_minutes: 60,
  handling_days: 1,
  sender_city_ref: null,
  sender_city_name: null,
};

const LIMITS = {
  max_discount_pct: [0, 50],
  offer_minutes: [10, 1440],
  handling_days: [0, 14],
} as const;

function AiStorefrontPage() {
  const { current, currentTenantId, tenants, loading } = useTenantContext();
  const tenantId = currentTenantId ?? current?.tenant_id ?? tenants[0]?.tenant_id ?? null;
  const slug = tenants.find((t) => t.tenant_id === tenantId)?.tenant_slug ?? current?.tenant_slug;

  if (loading) return <Skeleton className="h-64 w-full" />;
  if (!tenantId || !slug) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Бренд не обрано</CardTitle>
          <CardDescription>Спочатку створіть або оберіть бренд.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link to="/brand">Назад</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }
  return <ShopChannel key={tenantId} tenantId={tenantId} slug={slug} />;
}

function ShopChannel({ tenantId, slug }: { tenantId: string; slug: string }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Settings | null>(null);
  const settings = useQuery({
    queryKey: ["ai-storefront", tenantId],
    queryFn: async (): Promise<Settings> => {
      const { data, error } = await supabase
        .from("ai_storefront_settings")
        .select(
          "catalog_enabled, ordering_enabled, max_discount_pct, offer_minutes, handling_days, sender_city_ref, sender_city_name",
        )
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (error) throw error;
      return data ?? DEFAULTS;
    },
  });
  useEffect(() => {
    if (settings.data) setForm(settings.data);
  }, [settings.data]);

  const orders = useQuery({
    queryKey: ["ai-storefront-orders", tenantId],
    queryFn: async () => {
      const fromAgents = () =>
        supabase
          .from("orders")
          .select("id", { count: "exact", head: true })
          .eq("tenant_id", tenantId)
          .eq("metadata->>channel", "ai_agent");
      const [all, paid] = await Promise.all([
        fromAgents(),
        fromAgents().in("status", ["paid", "fulfilled"]),
      ]);
      if (all.error ?? paid.error) throw all.error ?? paid.error;
      return { all: all.count ?? 0, paid: paid.count ?? 0 };
    },
  });

  const save = useMutation({
    mutationFn: async (s: Settings) => {
      const { error } = await supabase.rpc("save_ai_storefront_settings", {
        _tenant_id: tenantId,
        _catalog_enabled: s.catalog_enabled,
        _ordering_enabled: s.ordering_enabled,
        _max_discount_pct: s.max_discount_pct,
        _offer_minutes: s.offer_minutes,
        _handling_days: s.handling_days,
        _sender_city_ref: s.sender_city_ref ?? undefined,
        _sender_city_name: s.sender_city_name ?? undefined,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Збережено");
      return queryClient.invalidateQueries({ queryKey: ["ai-storefront", tenantId] });
    },
    onError: (error: Error) =>
      toast.error(
        error.message.includes("forbidden")
          ? "Змінювати ці налаштування може лише власник або адміністратор."
          : "Не вдалося зберегти. Спробуйте ще раз.",
      ),
  });

  if (settings.isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Не вдалося завантажити налаштування</CardTitle>
        </CardHeader>
        <CardContent>
          <Button onClick={() => void settings.refetch()}>Спробувати ще раз</Button>
        </CardContent>
      </Card>
    );
  }
  if (!form) return <Skeleton className="h-64 w-full" />;

  const set = (patch: Partial<Settings>) => setForm({ ...form, ...patch });
  const invalid = (Object.keys(LIMITS) as (keyof typeof LIMITS)[]).some((k) => {
    const [min, max] = LIMITS[k];
    return !Number.isInteger(form[k]) || form[k] < min || form[k] > max;
  });
  const links = shopLinks(slug);

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-foreground">Продажі через ШІ</h1>
        <p className="mt-1 max-w-prose text-sm text-muted-foreground">
          ШІ-помічники покупців бачать назви, ціни й залишки ваших товарів. Собівартість, маржа та
          дані клієнтів їм недоступні.
        </p>
        {orders.data && (
          <p className="mt-2 text-sm text-foreground">
            Замовлень від ШІ-помічників: {orders.data.all}, оплачено: {orders.data.paid}
          </p>
        )}
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Доступ</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <Toggle
            id="catalog"
            label="Відкритий каталог"
            hint="Вимкніть, щоб сховати магазин від ШІ-помічників. Сайт працюватиме як раніше."
            checked={form.catalog_enabled}
            onChange={(v) => set({ catalog_enabled: v })}
          />
          <Toggle
            id="ordering"
            label="Замовлення від помічника"
            hint="Помічник створює неоплачене замовлення, а покупець сам платить на вашій сторінці. Якщо вимкнено, помічник дає лише посилання на кошик."
            checked={form.ordering_enabled}
            disabled={!form.catalog_enabled}
            onChange={(v) => set({ ordering_enabled: v })}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Персональна знижка</CardTitle>
          <CardDescription>
            Помічник отримує одноразовий код у межах вашого ліміту. Повний ліміт діє для товарів,
            які продаються повільно, для решти він удвічі менший. Якщо ціна впаде нижче собівартості
            з мінімальною маржею або собівартість невідома, знижки не буде.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <NumberField
            id="discount"
            label="Найбільша знижка, %"
            hint="0 означає без знижок"
            range={LIMITS.max_discount_pct}
            value={form.max_discount_pct}
            onChange={(v) => set({ max_discount_pct: v })}
          />
          <NumberField
            id="minutes"
            label="Скільки діє код, хвилин"
            hint="Від 10 до 1440"
            range={LIMITS.offer_minutes}
            value={form.offer_minutes}
            onChange={(v) => set({ offer_minutes: v })}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Доставка</CardTitle>
          <CardDescription>
            За містом відправлення Нова пошта рахує дату прибуття. Без нього помічник скаже, що дата
            невідома.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <CityField
            name={form.sender_city_name}
            onChange={(city) =>
              set({ sender_city_ref: city?.ref ?? null, sender_city_name: city?.name ?? null })
            }
          />
          <NumberField
            id="handling"
            label="Днів до відправлення"
            hint="0, якщо відправляєте в день оплати"
            range={LIMITS.handling_days}
            value={form.handling_days}
            onChange={(v) => set({ handling_days: v })}
          />
        </CardContent>
      </Card>

      <Button onClick={() => save.mutate(form)} disabled={invalid || save.isPending}>
        {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        Зберегти
      </Button>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Адреси для підключення</CardTitle>
          <CardDescription>
            Адресу MCP додають у ChatGPT, Perplexity або Claude як власний конектор без входу.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <CopyRow label="MCP-сервер" value={links.mcp} />
          <CopyRow label="Каталог JSON" value={links.catalog} />
          <CopyRow label="Schema.org" value={links.schema_org} />
          <CopyRow label="llms.txt" value={links.llms_txt} />
        </CardContent>
      </Card>
    </div>
  );
}

function Toggle(props: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <Label htmlFor={props.id}>{props.label}</Label>
        <p id={`${props.id}-hint`} className="mt-1 max-w-prose text-sm text-muted-foreground">
          {props.hint}
        </p>
      </div>
      <Switch
        id={props.id}
        aria-describedby={`${props.id}-hint`}
        checked={props.checked}
        disabled={props.disabled}
        onCheckedChange={props.onChange}
      />
    </div>
  );
}

function NumberField(props: {
  id: string;
  label: string;
  hint: string;
  range: readonly [number, number];
  value: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(props.value));
  return (
    <div className="space-y-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input
        id={props.id}
        type="number"
        inputMode="numeric"
        min={props.range[0]}
        max={props.range[1]}
        value={text}
        aria-describedby={`${props.id}-hint`}
        onChange={(e) => {
          setText(e.target.value);
          props.onChange(e.target.value === "" ? Number.NaN : Number(e.target.value));
        }}
      />
      <p id={`${props.id}-hint`} className="text-xs text-muted-foreground">
        {props.hint}
      </p>
    </div>
  );
}

function CityField(props: { name: string | null; onChange: (city: NPCity | null) => void }) {
  const [query, setQuery] = useState("");
  const [cities, setCities] = useState<NPCity[] | null>(null);
  const find = useMutation({
    mutationFn: () => searchCities(query.trim()),
    onSuccess: setCities,
    onError: (error: Error) => toast.error(error.message),
  });

  if (props.name) {
    return (
      <div className="space-y-1.5">
        <Label>Місто відправлення</Label>
        <div className="flex items-center gap-3">
          <span className="text-sm text-foreground">{props.name}</span>
          <Button variant="outline" size="sm" onClick={() => props.onChange(null)}>
            Змінити
          </Button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (query.trim().length >= 2) find.mutate();
      }}
    >
      <Label htmlFor="city">Місто відправлення</Label>
      <div className="flex gap-2">
        <Input
          id="city"
          value={query}
          placeholder="Наприклад, Львів"
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button type="submit" variant="outline" disabled={query.trim().length < 2}>
          Знайти
        </Button>
      </div>
      {cities?.length === 0 && (
        <p className="text-xs text-muted-foreground">Такого міста немає в базі Нової пошти.</p>
      )}
      {cities?.map((c) => (
        <button
          key={c.ref}
          type="button"
          className="block w-full rounded-md border px-3 py-2 text-left text-sm text-foreground hover:bg-muted"
          onClick={() => {
            setCities(null);
            props.onChange({ ...c, name: c.present || c.name });
          }}
        >
          {c.present || c.name}
        </button>
      ))}
    </form>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <span className="w-28 shrink-0 text-sm text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs">{value}</code>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Скопіювати: ${label}`}
        onClick={() => {
          navigator.clipboard.writeText(value).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            },
            () => toast.error("Не вдалося скопіювати"),
          );
        }}
      >
        {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
      </Button>
    </div>
  );
}
