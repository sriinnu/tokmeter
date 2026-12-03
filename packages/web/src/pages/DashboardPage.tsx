import { useMemo } from "react";
import { AmbientBand } from "../ambient/AmbientBand.js";
import { DataGate } from "../components/DataGate.js";
import { EstimateNote } from "../components/EstimateNote.js";
import { PageHeader } from "../components/PageHeader.js";
import { useLocalDateKey } from "../hooks/useNow.js";
import type { TokmeterData } from "../hooks/useTokmeterData.js";
import { parseDateKey } from "../lib/dates.js";
import { formatTimestamp } from "../lib/format.js";
import { buildPeriodTotals } from "../lib/periods.js";
import { computeSpendTempo } from "../lib/tempo.js";
import { ModelsCard, ProvidersCard } from "./dashboard/BreakdownCards.js";
import { buildDashboardInsights } from "./dashboard/buildDashboardInsights.js";
import { DailySpendCard } from "./dashboard/DailySpendCard.js";
import { EfficiencyStrip } from "./dashboard/EfficiencyStrip.js";
import { LiveSessionsCard } from "./dashboard/LiveSessionsCard.js";
import { PeriodTiles } from "./dashboard/PeriodTiles.js";
import { TodayCard } from "./dashboard/TodayCard.js";
import { TopProjectsCard } from "./dashboard/TopProjectsCard.js";

export function DashboardPage() {
  return <DataGate>{(data) => <Overview data={data} />}</DataGate>;
}

function Overview({ data }: { data: TokmeterData }) {
  const todayKey = useLocalDateKey();
  const insights = useMemo(() => buildDashboardInsights(data, todayKey), [data, todayKey]);
  const unpricedModels = useMemo(
    () => (data.meta.unpricedModels ? new Set(data.meta.unpricedModels) : undefined),
    [data.meta.unpricedModels]
  );
  const periods = useMemo(
    () => buildPeriodTotals(data.daily, data.stats, parseDateKey(todayKey).getTime()),
    [data.daily, data.stats, todayKey]
  );
  const tempo = useMemo(
    () =>
      computeSpendTempo(
        data.daily,
        data.meta,
        Math.max(Date.now(), parseDateKey(todayKey).getTime())
      ),
    [data.daily, data.meta, todayKey]
  );

  const ledger = useMemo(
    () => (
      <>
        <PeriodTiles data={data} periods={periods} today={insights.today} todayKey={todayKey} />
        <EfficiencyStrip insights={insights} />
        <DailySpendCard
          daily={data.daily}
          meta={data.meta}
          todayKey={todayKey}
          storageKey="tokmeter.range.overview"
        />
        <div className="grid gap-5 lg:grid-cols-2">
          <TodayCard
            insights={insights}
            records={data.records}
            timeOfDay={data.timeOfDay}
            unpricedModels={unpricedModels}
          />
          <ProvidersCard insights={insights} />
          <ModelsCard insights={insights} unpricedModels={unpricedModels} />
          <TopProjectsCard insights={insights} />
        </div>
      </>
    ),
    [data, insights, periods, todayKey, unpricedModels]
  );

  return (
    <>
      <AmbientBand tempo={tempo}>
        <PageHeader
          title="Overview"
          description={
            data.stats.lastUsed
              ? `Last activity ${formatTimestamp(data.stats.lastUsed)} · ${data.stats.projects} projects · ${data.stats.providers} providers`
              : "Waiting for the first tracked request"
          }
        />
      </AmbientBand>
      {ledger}
      <LiveSessionsCard />
      <EstimateNote />
    </>
  );
}
