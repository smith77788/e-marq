/** Dashboard of the demo workspace: the agents' cards first, then what they are based on. */
import { AnalyticsWindowProvider } from "@/components/owner/AnalyticsWindow";
import { LifecycleDistribution } from "@/components/owner/LifecycleDistribution";
import { RevenueTrendChart } from "@/components/owner/RevenueTrendChart";

type Props = { tenantId: string; brandName: string };

export function DemoCockpit({ tenantId, brandName }: Props) {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">{brandName}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Агенти знайшли, де магазин втрачає гроші. Вирішуєте ви: «Так», «Ні» або «Відкотити».
        </p>
      </div>
      <AnalyticsWindowProvider initial={30}>
        <div className="grid gap-4 lg:grid-cols-2">
          <RevenueTrendChart tenantId={tenantId} />
          <LifecycleDistribution tenantId={tenantId} />
        </div>
      </AnalyticsWindowProvider>
    </div>
  );
}
