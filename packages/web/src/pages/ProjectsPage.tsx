import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { DataGate } from "../components/DataGate.js";
import { EstimateNote } from "../components/EstimateNote.js";
import { PageHeader } from "../components/PageHeader.js";
import { ProjectModelMix } from "../components/ProjectModelMix.js";
import { SortableHead } from "../components/SortableHead.js";
import { Sparkline } from "../components/Sparkline.js";
import { EmptyState } from "../components/states.js";
import { Card, CardContent } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { NativeSelect } from "../components/ui/native-select.js";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table.js";
import { useLocalDateKey } from "../hooks/useNow.js";
import { useSort } from "../hooks/useSort.js";
import type { TokmeterData } from "../hooks/useTokmeterData.js";
import { dateRange } from "../lib/dates.js";
import {
  formatCompact,
  formatCurrency,
  formatInteger,
  formatPercent,
  formatTimestamp,
  plural,
  projectSubagentShare,
  projectSubagentTooltip,
} from "../lib/format.js";
import { projectHref } from "./projects/project-href.js";
import {
  ALL_FILTER,
  filterAndSliceProjects,
  getScopedModels,
  isEmptySyntheticModel,
  type ProjectRow,
} from "./projects/projects-filter.js";

type Column = "project" | "cost" | "tokens" | "days" | "models" | "lastUsed";
const ACCESSORS: Record<Column, (row: ProjectRow) => number | string> = {
  project: (r) => r.project.project.toLowerCase(),
  cost: (r) => (r.slice ? r.slice.cost : r.project.totalCost),
  tokens: (r) => (r.slice ? r.slice.totalTokens : r.project.totalTokens),
  days: (r) => r.project.activeDays,
  models: (r) => r.modelCount,
  lastUsed: (r) => r.project.lastUsed,
};

export function ProjectsPage() {
  return <DataGate>{(data) => <ProjectsView data={data} />}</DataGate>;
}

function ProjectsView({ data }: { data: TokmeterData }) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState(ALL_FILTER);
  const [model, setModel] = useState(ALL_FILTER);
  const todayKey = useLocalDateKey();

  const providers = useMemo(
    () =>
      [
        ...new Set(
          data.projects.flatMap((p) =>
            p.models.filter((m) => !isEmptySyntheticModel(m)).map((m) => m.provider)
          )
        ),
      ].sort(),
    [data.projects]
  );

  const models = useMemo(() => getScopedModels(data.projects, provider), [data.projects, provider]);

  useEffect(() => {
    if (model !== ALL_FILTER && !models.includes(model)) {
      setModel(ALL_FILTER);
    }
  }, [model, models]);

  const handleProviderChange = (nextProvider: string) => {
    setProvider(nextProvider);
    if (model !== ALL_FILTER && !getScopedModels(data.projects, nextProvider).includes(model)) {
      setModel(ALL_FILTER);
    }
  };

  const rows = useMemo(
    () => filterAndSliceProjects(data.projects, { query, provider, model }),
    [data.projects, query, provider, model]
  );

  const { sorted, sort, toggle } = useSort(rows, ACCESSORS, { key: "cost", direction: "desc" });
  const totalCost = data.stats.totalCost;
  const unpricedModels = useMemo(
    () => (data.meta.unpricedModels ? new Set(data.meta.unpricedModels) : undefined),
    [data.meta.unpricedModels]
  );
  const last30 = useMemo(() => dateRange(todayKey, 30), [todayKey]);

  return (
    <>
      <PageHeader
        title="Projects"
        description={`${plural(data.projects.length, "project")} · costs are all-time estimates`}
      />
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3 sm:px-5">
          <div className="relative min-w-0 flex-1 basis-56">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter projects"
              aria-label="Filter projects by name"
              className="pl-8"
            />
          </div>
          <NativeSelect
            value={provider}
            onChange={(event) => handleProviderChange(event.target.value)}
            aria-label="Filter by provider"
            className="w-full sm:w-44"
          >
            <option value={ALL_FILTER}>All providers</option>
            {providers.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            value={model}
            onChange={(event) => setModel(event.target.value)}
            aria-label="Filter by model"
            className="w-full sm:w-52"
          >
            <option value={ALL_FILTER}>All models</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </NativeSelect>
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {rows.length === data.projects.length
              ? `${formatInteger(rows.length)} shown`
              : `${formatInteger(rows.length)} of ${formatInteger(data.projects.length)}`}
          </span>
        </div>
        <CardContent className="px-0 pt-0 pb-0 sm:px-0">
          {sorted.length === 0 ? (
            <div className="p-4">
              <EmptyState
                title={data.projects.length === 0 ? "No projects yet" : "No projects match"}
                message={
                  data.projects.length === 0
                    ? undefined
                    : "Try a different name, provider, or model."
                }
              />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHead column="project" sort={sort} onSort={toggle}>
                    Project
                  </SortableHead>
                  <SortableHead column="cost" sort={sort} onSort={toggle} align="right">
                    Est. cost
                  </SortableHead>
                  <TableHead className="hidden text-right lg:table-cell">Share</TableHead>
                  <SortableHead column="tokens" sort={sort} onSort={toggle} align="right">
                    Tokens
                  </SortableHead>
                  <SortableHead
                    column="days"
                    sort={sort}
                    onSort={toggle}
                    align="right"
                    className="hidden sm:table-cell"
                  >
                    Days
                  </SortableHead>
                  <SortableHead
                    column="models"
                    sort={sort}
                    onSort={toggle}
                    align="right"
                    className="hidden md:table-cell"
                  >
                    Models
                  </SortableHead>
                  <SortableHead
                    column="lastUsed"
                    sort={sort}
                    onSort={toggle}
                    className="hidden md:table-cell"
                  >
                    Last used
                  </SortableHead>
                  <TableHead className="hidden lg:table-cell">Last 30 days</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map(({ project: p, slice, modelCount }) => {
                  const byDate = new Map(p.dailyBreakdown.map((d) => [d.date, d.cost]));
                  const displayTokens = slice ? slice.totalTokens : p.totalTokens;
                  const hasUnpriced = (slice ? [] : p.models).some(
                    (m) => unpricedModels?.has(m.model) && m.cost <= 0 && m.totalTokens > 0
                  );
                  const subTarget = slice
                    ? {
                        totalCost: slice.cost,
                        totalTokens: slice.totalTokens,
                        subagentCost: slice.subagentCost,
                        subagentTokens: slice.subagentTokens,
                        subagentRecords: slice.subagentRecords,
                        hasUnpricedBillable: hasUnpriced,
                      }
                    : { ...p, hasUnpricedBillable: hasUnpriced };
                  const subShare = projectSubagentShare(subTarget);
                  const subPct = subShare !== null ? Math.round(subShare * 100) : 0;
                  return (
                    <TableRow key={p.project}>
                      <TableCell className="max-w-56 overflow-hidden align-top sm:max-w-96">
                        <div className="flex items-center gap-2">
                          <Link
                            to={projectHref(p.project)}
                            className="min-w-0 truncate font-medium underline-offset-2 hover:underline"
                            title={p.project}
                          >
                            {p.project}
                          </Link>
                          {subPct >= 1 && (
                            <span
                              className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                              title={projectSubagentTooltip(subTarget)}
                            >
                              {subPct}% subagents
                            </span>
                          )}
                        </div>
                        <ProjectModelMix
                          project={p}
                          activeModel={model === ALL_FILTER ? undefined : model}
                          unpricedModels={unpricedModels}
                          showProviders
                        />
                      </TableCell>
                      <TableCell className="num text-right font-medium align-top">
                        {slice ? (
                          <div>
                            <div>{formatCurrency(slice.cost)}</div>
                            <div className="text-[11px] font-normal text-muted-foreground">
                              of {formatCurrency(p.totalCost)}
                            </div>
                          </div>
                        ) : (
                          formatCurrency(p.totalCost)
                        )}
                      </TableCell>
                      <TableCell className="num hidden text-right text-muted-foreground align-top lg:table-cell">
                        {slice ? (
                          <div>
                            <div>{totalCost > 0 ? formatPercent(slice.cost / totalCost) : "—"}</div>
                            <div className="text-[11px] font-normal text-muted-foreground">
                              of {totalCost > 0 ? formatPercent(p.totalCost / totalCost) : "—"}
                            </div>
                          </div>
                        ) : totalCost > 0 ? (
                          formatPercent(p.totalCost / totalCost)
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell
                        className="num text-right align-top"
                        title={formatInteger(displayTokens)}
                      >
                        {slice ? (
                          <div>
                            <div>{formatCompact(slice.totalTokens)}</div>
                            <div className="text-[11px] text-muted-foreground">
                              of {formatCompact(p.totalTokens)}
                            </div>
                          </div>
                        ) : (
                          formatCompact(p.totalTokens)
                        )}
                      </TableCell>
                      <TableCell className="num hidden text-right align-top sm:table-cell">
                        {p.activeDays}
                      </TableCell>
                      <TableCell className="num hidden text-right align-top md:table-cell">
                        {modelCount}
                      </TableCell>
                      <TableCell className="hidden text-muted-foreground align-top md:table-cell">
                        {formatTimestamp(p.lastUsed)}
                      </TableCell>
                      <TableCell className="hidden align-top lg:table-cell">
                        <Sparkline
                          values={last30.map((d) => byDate.get(d) ?? 0)}
                          width={96}
                          height={22}
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <EstimateNote />
    </>
  );
}
