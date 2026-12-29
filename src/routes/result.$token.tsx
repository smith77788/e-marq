/** /result/{token} — public page of a shared result, without any store data. */
import { useEffect } from "react";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MarketingFooter, MarketingHeader } from "@/components/marketing/MarketingShell";
import { supabase } from "@/integrations/supabase/client";
import { buildSeo, canonicalUrl, NOINDEX_META } from "@/lib/seo";
import {
  cardLines,
  referralPath,
  RESULT_TOKEN,
  resultCardSchema,
  resultImagePath,
  resultPath,
} from "@/lib/share/resultCard";

export const Route = createFileRoute("/result/$token")({
  loader: async ({ params }) => {
    if (!RESULT_TOKEN.test(params.token)) throw notFound();
    const { data, error } = await supabase.rpc("get_public_result_card", {
      _token: params.token,
    });
    if (error) throw new Error(error.message);
    if (!data) throw notFound();
    return resultCardSchema.parse(data);
  },
  head: ({ loaderData }) => {
    if (!loaderData) return { meta: NOINDEX_META };
    const l = cardLines(loaderData);
    const seo = buildSeo({
      title: `${l.amount} ${l.headline.join(" ")}`,
      description: `${l.details}, ${l.period}. ${l.method}.`,
      path: resultPath(loaderData.token),
      ogImage: canonicalUrl(resultImagePath(loaderData.token)),
    });
    return { ...seo, meta: [...seo.meta, ...NOINDEX_META] };
  },
  notFoundComponent: ClosedCard,
  component: ResultPage,
});

function ResultPage() {
  const card = Route.useLoaderData();
  const lines = cardLines(card);

  useEffect(() => {
    void (async () => {
      // A signed-in owner looking at their own card is not a new visitor.
      const { data } = await supabase.auth.getSession();
      if (data.session) return;
      await fetch(resultImagePath(card.token), { method: "POST", keepalive: true });
    })().catch((e: unknown) => console.warn("result view was not counted", e));
  }, [card.token]);

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <MarketingHeader />
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-10">
        <h1 className="sr-only">{`${lines.amount} ${lines.headline.join(" ")}`}</h1>
        <img
          src={resultImagePath(card.token)}
          width={1200}
          height={630}
          alt={`${lines.amount} ${lines.headline.join(" ")}. ${lines.details}, ${lines.period}.`}
          className="h-auto w-full rounded-2xl border border-border shadow-lg"
        />
        <section className="mt-8 text-center">
          <h2 className="text-2xl font-bold tracking-tight text-foreground">
            Скільки може заробити ваш магазин?
          </h2>
          <p className="mx-auto mt-2 max-w-xl text-muted-foreground">
            Агенти MARQ аналізують замовлення і пропонують дії, а ви їх схвалюєте. Без вашого «Так»
            жодне повідомлення не піде покупцям.
          </p>
          <Button asChild size="lg" className="mt-5">
            <a href={referralPath(card.referralCode)}>
              Спробувати MARQ
              <ArrowRight className="ml-1.5 h-4 w-4" />
            </a>
          </Button>
          <p className="mx-auto mt-8 max-w-xl text-xs text-muted-foreground">
            Сума взята з оплачених замовлень магазину за {lines.period}. {lines.method}.
          </p>
        </section>
      </main>
      <MarketingFooter />
    </div>
  );
}

function ClosedCard() {
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <MarketingHeader />
      <main className="mx-auto w-full max-w-xl flex-1 px-4 py-20 text-center">
        <h1 className="text-2xl font-bold text-foreground">Цю картку закрито</h1>
        <p className="mt-2 text-muted-foreground">
          Власник магазину закрив доступ до результату, або посилання неповне.
        </p>
        <Button asChild className="mt-5">
          <a href="/">На головну MARQ</a>
        </Button>
      </main>
      <MarketingFooter />
    </div>
  );
}
