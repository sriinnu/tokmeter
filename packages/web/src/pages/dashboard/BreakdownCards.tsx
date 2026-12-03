import { useState } from "react";
import { Link } from "react-router-dom";
import { BarList } from "../../charts/BarList.js";
import { EmptyState } from "../../components/states.js";
import { Button } from "../../components/ui/button.js";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card.js";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.js";
import {
  formatCompact,
  formatCostPerMillion,
  formatCurrency,
  formatPercent,
  plural,
} from "../../lib/format.js";
import { classifyCostStatus } from "../../lib/pricing-status.js";
import type { DashboardInsights } from "./buildDashboardInsights.js";

export function ProvidersCard({ insights }: { insights: DashboardInsights }) {
  const providers = insights.providerInsights;
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Providers</CardTitle>
          <CardDescription>Share of estimated cost, all time</CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        {providers.length === 0 ? (
          <EmptyState title="No provider history yet" />
        ) : (
          <BarList
            label="Providers by estimated cost"
            items={providers.map((p) => ({
              key: p.provider,
              label: p.provider,
              value: p.cost,
              valueText: formatCurrency(p.cost),
              detail: `${formatPercent(p.percentageOfTotal / 100)} · ${formatCompact(p.totalTokens)} tokens · ${formatCostPerMillion(p.costPerMillion)} · ${plural(p.projectCount, "project")}`,
            }))}
          />
        )}
      </CardContent>
    </Card>
  );
}

export function ModelsCard({
  insights,
  unpricedModels,
}: {
  insights: DashboardInsights;
  unpricedModels?: ReadonlySet<string>;
}) {
  const [scope, setScope] = useState<"all" | "today">("all");
  const rawModels = scope === "all" ? insights.topModels : insights.todayModels.slice(0, 8);
  const priced = rawModels.some((m) => m.cost > 0);
  const models = priced ? rawModels : [...rawModels].sort((a, b) => b.totalTokens - a.totalTokens);
  const scopeTotalTokens = models.reduce((sum, m) => sum + m.totalTokens, 0);

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>Top models</CardTitle>
          <CardDescription>
            {priced || models.length === 0 ? "By estimated cost" : "By token volume (unpriced)"}
          </CardDescription>
        </div>
        <ToggleGroup
          type="single"
          value={scope}
          onValueChange={(value) => value && setScope(value as "all" | "today")}
          aria-label="Model scope"
        >
          <ToggleGroupItem value="all">All time</ToggleGroupItem>
          <ToggleGroupItem value="today">Today</ToggleGroupItem>
        </ToggleGroup>
      </CardHeader>
      <CardContent className="grid gap-3">
        {models.length === 0 ? (
          <EmptyState title={scope === "today" ? "No models used today" : "No model history yet"} />
        ) : (
          <BarList
            label={`Top models by ${priced ? "estimated cost" : "token volume"}, ${scope === "all" ? "all time" : "today"}`}
            items={models.map((m) => {
              const status = classifyCostStatus(m.model, m.cost, m.totalTokens, unpricedModels);
              const pct = priced
                ? m.percentageOfTotal / 100
                : scopeTotalTokens > 0
                  ? m.totalTokens / scopeTotalTokens
                  : 0;
              const statusSuffix =
                status === "free" ? " · free" : status === "unpriced" ? " · unpriced" : "";
              return {
                key: `${m.provider}:${m.model}`,
                label: m.model,
                value: priced ? m.cost : m.totalTokens,
                valueText: priced
                  ? status === "priced" || status === "zero"
                    ? formatCurrency(m.cost)
                    : status
                  : `${formatCompact(m.totalTokens)} tok`,
                detail: `${m.provider} · ${formatCompact(m.totalTokens)} tokens · ${formatPercent(pct)} of ${scope === "all" ? "total" : "today"}${statusSuffix}`,
              };
            })}
          />
        )}
        <Button asChild variant="link" size="sm" className="justify-self-start px-0">
          <Link to="/models">All models</Link>
        </Button>
      </CardContent>
    </Card>
  );
}
