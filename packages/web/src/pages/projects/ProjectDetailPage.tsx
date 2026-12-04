import { summarizeProjectModels } from "@sriinnu/tokmeter-core/project-models";
import { projectNameIncludes, projectNamesMatch } from "@sriinnu/tokmeter-core/project-name";
import { ArrowLeft } from "lucide-react";
import { useMemo } from "react";
import { Link, useParams } from "react-router-dom";
import { BarList } from "../../charts/BarList.js";
import { DataGate } from "../../components/DataGate.js";
import { EstimateNote } from "../../components/EstimateNote.js";
import { KpiTile } from "../../components/KpiTile.js";
import { PageHeader } from "../../components/PageHeader.js";
import { ProjectModelMix } from "../../components/ProjectModelMix.js";
import { EmptyState } from "../../components/states.js";
import { TokenComposition } from "../../components/TokenComposition.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card.js";
import { useLocalDateKey } from "../../hooks/useNow.js";
import type { TokmeterData, TokmeterProjectSummary } from "../../hooks/useTokmeterData.js";
import {
  formatCompact,
  formatCostPerMillion,
  formatCurrency,
  formatInteger,
  formatPercent,
  formatTimestamp,
  plural,
  projectSubagentShare,
  projectSubagentTooltip,
} from "../../lib/format.js";
import { DailySpendCard } from "../dashboard/DailySpendCard.js";
import { ModelTable } from "../models/ModelTable.js";

export function ProjectDetailPage() {
  const { name } = useParams<{ name: string }>();
  return <DataGate>{(data) => <ProjectDetail data={data} requested={name ?? ""} />}</DataGate>;
}

export function findProject(
  projects: readonly TokmeterProjectSummary[],
  requested: string
): TokmeterProjectSummary | undefined {
  if (!requested) return undefined;
  // Exact match before normalised/fuzzy matching so distinct names (e.g.
  // "foo-bar" vs "foo/bar", or "." vs "..") never collide with another project.
  return (
    projects.find((p) => p.project === requested) ??
    projects.find((p) => p.project.toLowerCase() === requested.toLowerCase()) ??
    (requested === "." || requested === ".."
      ? undefined
      : (projects.find((p) => projectNamesMatch(p.project, requested)) ??
        projects.find((p) => projectNameIncludes(p.project, requested))))
  );
}

function ProjectDetail({ data, requested }: { data: TokmeterData; requested: string }) {
  const project = useMemo(() => findProject(data.projects, requested), [data.projects, requested]);
  const todayKey = useLocalDateKey();
  const unpricedModels = useMemo(
    () => (data.meta.unpricedModels ? new Set(data.meta.unpricedModels) : undefined),
    [data.meta.unpricedModels]
  );

  if (!project) {
    return (
      <>
        <BackLink />
        <PageHeader title="Project not found" />
        <EmptyState
          art="not-found"
          title="Nothing to show"
          message={`No project in this summary matches “${requested}”.`}
        />
      </>
    );
  }

  const share = data.stats.totalCost > 0 ? project.totalCost / data.stats.totalCost : 0;
  const costPerMillion =
    project.totalTokens > 0 ? (project.totalCost / project.totalTokens) * 1_000_000 : null;
  const uniqueModelCount = summarizeProjectModels(project).items.length;
  const hasUnpriced = project.models.some(
    (m) => unpricedModels?.has(m.model) && m.cost <= 0 && m.totalTokens > 0
  );
  const subShare = projectSubagentShare({ ...project, hasUnpricedBillable: hasUnpriced });
  const subPct = subShare !== null ? Math.round(subShare * 100) : 0;
  const subTooltip = projectSubagentTooltip({ ...project, hasUnpricedBillable: hasUnpriced });

  return (
    <>
      <BackLink />
      <PageHeader
        title={<span title={project.project}>{project.project}</span>}
        description={`Active ${formatTimestamp(project.firstUsed)} – ${formatTimestamp(project.lastUsed)}`}
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiTile
          label="Est. cost, all time"
          value={{ value: project.totalCost, format: formatCurrency }}
          secondary={`${formatPercent(share)} of all spend`}
        />
        <KpiTile
          label="Tokens"
          badge={
            subPct >= 1 ? (
              <Badge variant={subPct >= 80 ? "warning" : "outline"} title={subTooltip}>
                {subPct}% subagents
              </Badge>
            ) : undefined
          }
          value={{ value: project.totalTokens, format: formatCompact }}
          valueLabel={`${formatInteger(project.totalTokens)} tokens`}
          secondary={formatInteger(project.totalTokens)}
          footnote={subPct >= 1 ? subTooltip : undefined}
        />
        <KpiTile
          label="Active days"
          value={{ value: project.activeDays, format: formatInteger }}
          secondary={`${plural(uniqueModelCount, "model")} · ${plural(project.providers.length, "provider")}`}
        />
        <KpiTile
          label="Est. cost / 1M tokens"
          value={formatCostPerMillion(costPerMillion)}
          secondary="Blended across models"
        />
      </div>

      <DailySpendCard
        title="Daily usage for this project"
        storageKey="tokmeter.range.project"
        daily={project.dailyBreakdown}
        meta={data.meta}
        todayKey={todayKey}
      />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Token composition</CardTitle>
              <CardDescription>All time, by bucket</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <TokenComposition totals={project} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Providers</CardTitle>
              <CardDescription>Est. cost in this project</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <BarList
              label="Providers in this project by estimated cost"
              items={[...project.providers]
                .sort((a, b) => b.cost - a.cost)
                .map((p) => ({
                  key: p.provider,
                  label: p.provider,
                  value: p.cost,
                  valueText: formatCurrency(p.cost),
                  detail: `${formatCompact(p.totalTokens)} tokens · ${plural(p.models.length, "model")}`,
                }))}
            />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>Models in this project</CardTitle>
            <CardDescription>Share is of this project’s estimated cost</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="px-0 pb-1 sm:px-0">
          {uniqueModelCount > 1 && (
            <div className="border-b px-4 pb-3 sm:px-5">
              <ProjectModelMix
                project={project}
                unpricedModels={unpricedModels}
                showLeverageCallout
                maxPills={6}
              />
            </div>
          )}
          <ModelTable
            models={project.models}
            shareBase={project.totalCost}
            unpricedModels={unpricedModels}
          />
        </CardContent>
      </Card>
      <EstimateNote />
    </>
  );
}

function BackLink() {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-2 justify-self-start">
      <Link to="/projects">
        <ArrowLeft aria-hidden /> Projects
      </Link>
    </Button>
  );
}
