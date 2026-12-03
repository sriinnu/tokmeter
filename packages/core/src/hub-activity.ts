import type { DailyAggregate, ProjectDayBucket, TokenBuckets } from "./aggregates.js";
import { type AliasMap, isProjectHidden, resolveProjectName } from "./alias-service.js";
import { sanitizeDataLabel } from "./display-safety.js";
import type { ProviderId } from "./types.js";

export interface HubActivityScope {
  since?: string;
  until?: string;
  date?: string;
  project?: string;
  providers?: ProviderId[];
}

interface Usage extends TokenBuckets {
  totalTokens: number;
  cost: number;
  recordCount: number;
}

interface ActivityRow {
  name: string;
  totalTokens: number;
  cost: number;
}

interface ActivityDay {
  date: string;
  totals: Usage | null;
  projects: ActivityRow[] | null;
  providers: ActivityRow[] | null;
  models: ActivityRow[] | null;
}

export interface HubActivity {
  daily: { date: string; totalTokens: number; cost: number }[];
  unavailableDates: string[];
  projects: string[];
  providers: string[];
  day: ActivityDay | null;
}

function totalsOf(usage: Usage): Usage {
  return {
    totalTokens: usage.totalTokens,
    cost: usage.cost,
    recordCount: usage.recordCount,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
  };
}

function sumUsage(buckets: Usage[]): Usage {
  const sum = totalsOf({
    totalTokens: 0,
    cost: 0,
    recordCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  for (const bucket of buckets) {
    sum.totalTokens += bucket.totalTokens;
    sum.cost += bucket.cost;
    sum.recordCount += bucket.recordCount;
    sum.inputTokens += bucket.inputTokens;
    sum.outputTokens += bucket.outputTokens;
    sum.cacheReadTokens += bucket.cacheReadTokens;
    sum.cacheWriteTokens += bucket.cacheWriteTokens;
    sum.reasoningTokens += bucket.reasoningTokens;
  }
  return sum;
}

function rollUp<T extends Usage>(buckets: T[], identify: (bucket: T) => string): ActivityRow[] {
  const rows = new Map<string, ActivityRow>();
  for (const bucket of buckets) {
    const name = identify(bucket);
    const row = rows.get(name) ?? { name, totalTokens: 0, cost: 0 };
    row.totalTokens += bucket.totalTokens;
    row.cost += bucket.cost;
    rows.set(name, row);
  }
  return [...rows.values()];
}

/** A legacy day can have valid day/project/agent totals but no project × model detail. */
function crossCut(projects: ProjectDayBucket[], projectName: (raw: string) => string) {
  return projects.flatMap((project) =>
    Object.values(project.modelBuckets ?? {}).map((bucket) => ({
      ...bucket,
      project: projectName(project.project),
    }))
  );
}

function count(buckets: Usage[]): number {
  return buckets.reduce((total, bucket) => total + bucket.recordCount, 0);
}

export function computeHubActivity(
  days: Iterable<DailyAggregate>,
  aliases: AliasMap,
  scope: HubActivityScope
): HubActivity {
  const result: HubActivity = {
    daily: [],
    unavailableDates: [],
    projects: [],
    providers: [],
    day: null,
  };
  const projects = new Set<string>();
  const providers = new Set<string>();
  const agentFilter = scope.providers?.length ? new Set(scope.providers) : null;
  const displayName = (value: string) => sanitizeDataLabel(value) || "unknown";
  const projectName = (raw: string) => displayName(resolveProjectName(raw, aliases));
  const projectLabel = (raw: string) =>
    isProjectHidden(raw, aliases) ? "Hidden projects" : projectName(raw);

  for (const day of days) {
    if (scope.since && day.date < scope.since) continue;
    if (scope.until && day.date > scope.until) continue;
    const dayProjects = Object.values(day.projects);
    const dayProviders = Object.values(day.providers);
    for (const project of dayProjects) {
      if (!isProjectHidden(project.project, aliases)) projects.add(projectName(project.project));
    }
    for (const provider of dayProviders) providers.add(provider.provider);

    const matchingProjects = scope.project
      ? dayProjects.filter(
          (project) =>
            !isProjectHidden(project.project, aliases) &&
            projectName(project.project) === scope.project
        )
      : dayProjects;
    const matchingProviders = agentFilter
      ? dayProviders.filter((provider) => agentFilter.has(provider.provider))
      : dayProviders;
    const detail = day.date === scope.date;
    const cross =
      (detail && (scope.project || agentFilter)) || (scope.project && agentFilter)
        ? crossCut(matchingProjects, projectLabel)
        : [];
    const matchingCross = agentFilter
      ? cross.filter((bucket) => agentFilter.has(bucket.provider))
      : cross;
    const projectCount = count(matchingProjects);
    const providerCount = count(matchingProviders);
    const crossCount = count(matchingCross);
    // With both filters, either end can prove the cross-cut is complete. A
    // missing historical cross-cut is unknown unless one marginal proves zero.
    const jointComplete =
      projectCount === 0 ||
      providerCount === 0 ||
      count(cross) === projectCount ||
      crossCount === providerCount;
    let totals: Usage | null;
    if (scope.project && agentFilter) {
      totals = jointComplete ? sumUsage(matchingCross) : null;
    } else if (scope.project) {
      totals = sumUsage(matchingProjects);
    } else if (agentFilter) {
      totals = sumUsage(matchingProviders);
    } else {
      totals = day;
    }

    if (!totals) result.unavailableDates.push(day.date);
    else if (totals.recordCount > 0) {
      result.daily.push({ date: day.date, totalTokens: totals.totalTokens, cost: totals.cost });
    }
    if (!detail) continue;

    const unfiltered = !scope.project && !agentFilter;
    const crossComplete =
      scope.project && agentFilter
        ? jointComplete
        : totals !== null && crossCount === totals.recordCount;
    result.day = {
      date: day.date,
      totals: totals && totalsOf(totals),
      projects: agentFilter
        ? crossComplete
          ? rollUp(matchingCross, (bucket) => bucket.project)
          : null
        : rollUp(matchingProjects, (project) => projectLabel(project.project)),
      providers:
        (agentFilter && !scope.project) || unfiltered
          ? rollUp(matchingProviders, (bucket) => bucket.provider)
          : crossComplete
            ? rollUp(matchingCross, (bucket) => bucket.provider)
            : null,
      models: unfiltered
        ? rollUp(Object.values(day.models), (bucket) => displayName(bucket.model))
        : crossComplete
          ? rollUp(matchingCross, (bucket) => displayName(bucket.model))
          : null,
    };
  }

  result.daily.sort((a, b) => a.date.localeCompare(b.date));
  result.unavailableDates.sort((a, b) => a.localeCompare(b));
  result.projects = [...projects].sort((a, b) => a.localeCompare(b));
  result.providers = [...providers].sort();
  return result;
}
