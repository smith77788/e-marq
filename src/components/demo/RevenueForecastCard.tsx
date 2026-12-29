/** What the approved proposals are expected to bring. Always labelled as a forecast. */
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CHART } from "@/lib/chartColors";
import { buildRevenueForecast, FORECAST_DAYS, type ForecastInput } from "@/lib/demo/forecast";
import { formatMoney, formatNumber } from "@/lib/money";

type Props = {
  approved: readonly ForecastInput[];
  /** Forecast of every card, approved or not: keeps the scale still between clicks. */
  potentialCents: number;
};

export function RevenueForecastCard({ approved, potentialCents }: Props) {
  const points = buildRevenueForecast(approved).map((p) => ({ day: p.day, uah: p.cents / 100 }));
  const total = approved.reduce((sum, p) => sum + p.expectedRevenueCents, 0);

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Прогноз повернутої виручки</CardTitle>
        <CardDescription>
          За {FORECAST_DAYS} днів, за рекомендаціями, які ви погодили
        </CardDescription>
        <p aria-live="polite" className="pt-1 text-3xl font-semibold text-foreground">
          {formatMoney(total)}
        </p>
      </CardHeader>
      <CardContent>
        <div className="h-[200px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={CHART.gridStroke} vertical={false} />
              <XAxis
                dataKey="day"
                type="number"
                domain={[0, FORECAST_DAYS]}
                ticks={[0, 10, 20, 30]}
                tickFormatter={(day: number) => (day === 0 ? "Сьогодні" : `${day} дн.`)}
                tick={CHART.tickStyle}
                tickLine={false}
                axisLine={false}
              />
              <YAxis
                domain={[0, Math.max(1, potentialCents / 100)]}
                tickFormatter={(v: number) => formatNumber(Math.round(v))}
                tick={CHART.tickStyle}
                tickLine={false}
                axisLine={false}
                width={56}
              />
              <Tooltip
                contentStyle={CHART.tooltipStyle}
                labelFormatter={(day) => (Number(day) === 0 ? "Сьогодні" : `Через ${day} дн.`)}
                formatter={(value: number) => [formatMoney(value * 100), "Прогноз"]}
              />
              <Area
                type="linear"
                dataKey="uah"
                stroke={CHART.primary}
                strokeWidth={2}
                fill={CHART.primarySoft}
                animationDuration={600}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
        {approved.length === 0 && (
          <p className="pt-2 text-sm text-muted-foreground">
            Натисніть «Так» на будь-якій картці, і графік піде вгору.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
