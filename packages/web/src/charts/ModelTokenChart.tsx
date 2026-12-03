import { useMemo } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  ChartContainer,
  ChartLegend,
  ChartTooltip,
  ChartTooltipContent,
} from "../components/ui/chart.js";
import { useMediaQuery } from "../hooks/useMediaQuery.js";
import type { TokmeterModelSummary } from "../hooks/useTokmeterData.js";
import { formatCompact, formatInteger } from "../lib/format.js";
import { useMotion } from "../lib/motion.js";
import { TOKEN_BUCKETS, TOKEN_CONFIG } from "./token-buckets.js";

/** Horizontal stacked token buckets per model, largest volume first. */
export function ModelTokenChart({ models }: { models: TokmeterModelSummary[] }) {
  // Charts grow in (and morph on refresh) only when motion is on.
  const { enabled: animate } = useMotion();
  const narrow = useMediaQuery("(max-width: 639px)");
  const yAxisWidth = narrow ? 88 : 128;
  const maxLabelChars = narrow ? 13 : 20;
  const height = Math.max(160, models.length * 30 + 40);

  const { chartData, rowByKey, duplicateModels } = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of models) {
      counts.set(m.model, (counts.get(m.model) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [model, count] of counts) {
      if (count > 1) duplicates.add(model);
    }
    const byKey = new Map<string, TokmeterModelSummary & { barKey: string }>();
    const rows = models.map((m) => {
      const barKey = `${m.provider}:${m.model}`;
      const row = { ...m, barKey };
      byKey.set(barKey, row);
      return row;
    });
    return { chartData: rows, rowByKey: byKey, duplicateModels: duplicates };
  }, [models]);

  return (
    <div className="grid gap-2">
      <ChartContainer config={TOKEN_CONFIG} style={{ height }}>
        <BarChart
          data={chartData}
          layout="vertical"
          margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
          barCategoryGap="22%"
        >
          <CartesianGrid horizontal={false} />
          <XAxis
            type="number"
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: number) => formatCompact(v)}
          />
          <YAxis
            type="category"
            dataKey="barKey"
            width={yAxisWidth}
            tickLine={false}
            axisLine={false}
            tickFormatter={(barKey: string) => {
              const row = rowByKey.get(barKey);
              const label = row
                ? duplicateModels.has(row.model)
                  ? `${row.model} (${row.provider})`
                  : row.model
                : barKey;
              return label.length > maxLabelChars ? `${label.slice(0, maxLabelChars - 1)}…` : label;
            }}
          />
          <ChartTooltip
            cursor={{ fill: "var(--muted)", opacity: 0.6 }}
            content={({ active, payload, label }) => {
              const row = rowByKey.get(String(label ?? ""));
              return (
                <ChartTooltipContent
                  active={active}
                  payload={payload as never}
                  label={row ? row.model : (label as string)}
                  hideZero
                  valueFormatter={(v) => formatInteger(v)}
                  footer={() =>
                    row ? (
                      <div className="mt-1.5 flex justify-between gap-4 border-t pt-1.5 text-muted-foreground">
                        <span>Provider</span>
                        <span className="text-foreground">{row.provider}</span>
                      </div>
                    ) : null
                  }
                />
              );
            }}
          />
          {TOKEN_BUCKETS.map((key, index) => (
            <Bar
              key={key}
              dataKey={key}
              stackId="m"
              fill={`var(--color-${key})`}
              stroke="var(--card)"
              strokeWidth={1}
              radius={index === TOKEN_BUCKETS.length - 1 ? [0, 3, 3, 0] : 0}
              isAnimationActive={animate}
              animationDuration={500}
              animationEasing="ease-out"
            />
          ))}
        </BarChart>
      </ChartContainer>
      <ChartLegend config={TOKEN_CONFIG} />
    </div>
  );
}
