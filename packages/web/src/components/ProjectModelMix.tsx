import { type ModelFamily, summarizeProjectModels } from "@sriinnu/tokmeter-core/project-models";
import type { TokmeterProjectSummary } from "../hooks/useTokmeterData.js";
import { formatCompact, formatCurrency, formatPercent } from "../lib/format.js";
import { classifyCostStatus } from "../lib/pricing-status.js";

const FAMILY_CSS: Record<ModelFamily, string> = {
  gpt: "var(--family-gpt)",
  gemini: "var(--family-gemini)",
  claude: "var(--family-claude)",
  deepseek: "var(--family-deepseek)",
  qwen: "var(--family-qwen)",
  kimi: "var(--family-kimi)",
  other: "var(--family-other)",
};

export interface ProjectModelMixProps {
  project: Pick<TokmeterProjectSummary, "models" | "providers" | "totalCost" | "totalTokens">;
  /** When filtered to a specific model, highlights matching pills/segments and dims others. */
  activeModel?: string;
  /** Optional set of unpriced model IDs from scan metadata. */
  unpricedModels?: ReadonlySet<string>;
  /** Show the provider list ("via antigravity + claude-code") below the model pills. */
  showProviders?: boolean;
  /** Surface the Volume-vs-Spend leverage callout when present. */
  showLeverageCallout?: boolean;
  /** Maximum inline model pills to display before rolling into a "+N" badge. */
  maxPills?: number;
}

export function ProjectModelMix({
  project,
  activeModel,
  unpricedModels,
  showProviders = false,
  showLeverageCallout = false,
  maxPills = 3,
}: ProjectModelMixProps) {
  const mix = summarizeProjectModels(project);
  const needle = activeModel?.trim().toLowerCase() ?? "";

  if (mix.items.length === 0) {
    return showProviders ? (
      <div className="truncate text-xs text-muted-foreground">
        {project.providers.map((x) => x.provider).join(", ") || "—"}
      </div>
    ) : null;
  }

  let shown = mix.items.slice(0, maxPills);
  if (needle && maxPills > 0) {
    const matchedIndex = mix.items.findIndex((item) => item.model.toLowerCase() === needle);
    if (matchedIndex >= maxPills) {
      shown = [...mix.items.slice(0, maxPills - 1), mix.items[matchedIndex]];
    }
  }
  const shownModels = new Set(shown.map((item) => item.model));
  const hiddenItems = mix.items.filter((item) => !shownModels.has(item.model));
  const overflow = hiddenItems.length;
  const spendSegments = mix.items.filter((i) => i.cost > 0);
  const showSpendBar = mix.hasMultipleModels && spendSegments.length > 0;
  const showVolumeBar = mix.hasMultipleModels && mix.hasVolumeSpendDivergence;

  return (
    <div className="mt-1 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1">
        {shown.map((item) => {
          const isMatch = !needle || item.model.toLowerCase() === needle;
          const status = classifyCostStatus(
            item.model,
            item.cost,
            item.totalTokens,
            unpricedModels
          );
          const metricLabel =
            status === "priced"
              ? formatCurrency(item.cost)
              : status === "free"
                ? `free · ${formatCompact(item.totalTokens)}`
                : status === "unpriced"
                  ? `unpriced · ${formatCompact(item.totalTokens)}`
                  : formatCompact(item.totalTokens);
          const costTitle =
            status === "free"
              ? "free ($0)"
              : status === "unpriced"
                ? "unpriced ($0)"
                : formatCurrency(item.cost);
          return (
            <span
              key={item.model}
              title={`${item.model} (${item.providers.join(", ")}) — ${costTitle} · ${formatCompact(item.totalTokens)} tokens (${formatPercent(item.tokenShare)} of tokens)`}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] leading-tight transition-opacity ${
                needle && isMatch
                  ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                  : "border-border/70 bg-muted/40 text-foreground"
              } ${needle && !isMatch ? "opacity-45" : ""}`}
            >
              <span
                className="inline-block size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: FAMILY_CSS[item.family] }}
                aria-hidden
              />
              <span className="max-w-36 truncate">{item.model}</span>
              <span className="num text-muted-foreground">{metricLabel}</span>
            </span>
          );
        })}
        {overflow > 0 && (
          <span
            className="text-[11px] text-muted-foreground"
            title={hiddenItems.map((i) => i.model).join(", ")}
          >
            +{overflow}
          </span>
        )}
      </div>

      {(showSpendBar || showVolumeBar) && (
        <div
          className="max-w-sm space-y-1"
          title={mix.leverageNote ?? "Proportional model split across spend and token volume"}
        >
          {showSpendBar && (
            <div className="flex items-center gap-2">
              {showVolumeBar && (
                <span className="w-10 shrink-0 text-[10px] text-muted-foreground">Spend</span>
              )}
              <div className="flex h-1.5 flex-1 gap-0.5 overflow-hidden rounded-full bg-muted/50">
                {spendSegments.map((item) => {
                  const isMatch = !needle || item.model.toLowerCase() === needle;
                  return (
                    <div
                      key={`cost-${item.model}`}
                      style={{
                        width: `${Math.max(item.costShare * 100, 3)}%`,
                        backgroundColor: FAMILY_CSS[item.family],
                        opacity: needle && !isMatch ? 0.25 : 1,
                      }}
                      title={`${item.model}: ${formatCurrency(item.cost)} (${formatPercent(item.costShare)} of spend)`}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {showVolumeBar && (
            <div className="flex items-center gap-2">
              <span className="w-10 shrink-0 text-[10px] text-muted-foreground">Tokens</span>
              <div className="flex h-1.5 flex-1 gap-0.5 overflow-hidden rounded-full bg-muted/50">
                {mix.byTokens.map((item) => {
                  const isMatch = !needle || item.model.toLowerCase() === needle;
                  return (
                    <div
                      key={`tok-${item.model}`}
                      style={{
                        width: `${Math.max(item.tokenShare * 100, item.totalTokens > 0 ? 3 : 0)}%`,
                        backgroundColor: FAMILY_CSS[item.family],
                        opacity: needle && !isMatch ? 0.25 : 0.8,
                      }}
                      title={`${item.model}: ${formatCompact(item.totalTokens)} tokens (${formatPercent(item.tokenShare)} of volume)`}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {showLeverageCallout && mix.leverageNote && (
        <div className="text-xs text-muted-foreground">{mix.leverageNote}</div>
      )}

      {showProviders && project.providers.length > 0 && (
        <div className="truncate text-xs text-muted-foreground">
          via {project.providers.map((x) => x.provider).join(" + ")}
        </div>
      )}
    </div>
  );
}
