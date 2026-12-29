/**
 * /r/<code>: public landing for referral links, of stores and of partners.
 * Remembers the code, so that a store created later is attributed to it.
 */
import { useEffect } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Handshake } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";
import { withTimeout } from "@/lib/async/withTimeout";
import { partnerKindLabel } from "@/lib/partners/money";
import { normalizeReferralCode, rememberReferral } from "@/lib/partners/referral";
import { NOINDEX_META } from "@/lib/seo";

export const Route = createFileRoute("/r/$code")({
  head: () => ({ meta: [{ title: "Запрошення до MARQ" }, ...NOINDEX_META] }),
  component: ReferralPage,
});

function ReferralPage() {
  const code = normalizeReferralCode(Route.useParams().code);
  const { user, loading } = useAuth();
  const info = useQuery({
    queryKey: ["referral-info", code],
    enabled: !!code,
    queryFn: async () => {
      const { data, error } = await withTimeout(
        supabase.rpc("get_referral_info", { _code: code ?? "" }),
        10_000,
        "Запит триває занадто довго.",
      );
      if (error) throw error;
      return data[0] ?? null;
    },
  });
  const valid = !!info.data;

  useEffect(() => {
    if (valid && code) rememberReferral(code);
  }, [valid, code]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md">
        {code && info.isPending ? (
          <CardContent className="space-y-3 pt-6">
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-20 w-full" />
          </CardContent>
        ) : info.isError ? (
          <CardHeader>
            <CardTitle>Не вдалося перевірити посилання</CardTitle>
            <CardDescription>Перевірте інтернет і спробуйте ще раз.</CardDescription>
            <Button className="mt-4 w-fit" onClick={() => void info.refetch()}>
              Спробувати ще раз
            </Button>
          </CardHeader>
        ) : !code || !info.data ? (
          <CardHeader>
            <CardTitle>Посилання недійсне</CardTitle>
            <CardDescription>Попросіть нове посилання або почніть без запрошення.</CardDescription>
            <Button asChild className="mt-4 w-fit">
              <Link to="/">Про MARQ</Link>
            </Button>
          </CardHeader>
        ) : (
          <>
            <CardHeader>
              <Handshake className="h-6 w-6 text-primary" />
              <CardTitle className="mt-2">
                {info.data.kind === "partner"
                  ? `${info.data.partner_name} запрошує ваш магазин у MARQ`
                  : "Вас запросив власник магазину, який працює з MARQ"}
              </CardTitle>
              <CardDescription>
                {info.data.kind === "partner"
                  ? `${partnerKindLabel(info.data.partner_kind)}. Партнер отримує комісію з ваших оплат MARQ, ціна для вас не змінюється. Доступ до даних магазину відкриваєте лише ви.`
                  : "MARQ знаходить, де магазин втрачає продажі, і пропонує дії. Нічого не виконується без вашого «Так»."}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {!loading && user ? (
                <Button asChild>
                  <Link to="/connect/$code" params={{ code }}>
                    Підключити магазин
                  </Link>
                </Button>
              ) : (
                <>
                  <Button asChild>
                    <Link to="/signup">Створити акаунт</Link>
                  </Button>
                  <Button asChild variant="outline">
                    <Link to="/connect/$code" params={{ code }}>
                      У мене вже є акаунт
                    </Link>
                  </Button>
                </>
              )}
            </CardContent>
          </>
        )}
      </Card>
    </main>
  );
}
