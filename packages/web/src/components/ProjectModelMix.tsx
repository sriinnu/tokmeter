import { type ModelFamily, summarizeProjectModels } from "@sriinnu/tokmeter-core/project-models";
import type { TokmeterProjectSummary } from "../hooks/useTokmeterData.js";
import { formatCompact, formatCurrency, formatPercent } from "../lib/format.js";

const FAMILY_CSS: Record<ModelFamily, string> = {
  gpt: "var(--chart-1, #2563eb)",
  gemini: "var(--chart-2, #0d9488)",
  claude: "var(--chart-3, #d97706)",
  deepseek: "var(--chart-4, #7c3aed)",
  qwen: "var(--chart-5, #db2777)",
  kimi: "var(--chart-6, #059669)",
  other: "var(--muted-foreground, #64748b)",
};

export interface ProjectModelMixProps {
  project: Pick<TokmeterProjectSummary, "models" | "providers" | "totalCost" | "totalTokens">;
  /** When filtered to a specific model, highlights matching pills/segments and dims others. */
  activeModel?: string;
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

  const shown = mix.items.slice(0, maxPills);
  const overflow = mix.items.length - shown.length;
  const spendSegments = mix.items.filter((i) => i.cost > 0);
  const showSpendBar = mix.hasMultipleModels && spendSegments.length > 0;
  const showVolumeBar = mix.hasMultipleModels && mix.hasVolumeSpendDivergence;

  return (
    <div className="mt-1 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1">
        {shown.map((item) => {
          const isMatch = !needle || item.model.toLowerCase().includes(needle);
          const metricLabel =
            item.cost > 0
              ? formatCurrency(item.cost)
              : item.isFree
                ? `free · ${formatCompact(item.totalTokens)}`
                : formatCompact(item.totalTokens);
          return (
            <span
              key={item.model}
              title={`${item.model} (${item.providers.join(", ")}) — ${formatCurrency(item.cost)} · ${formatCompact(item.totalTokens)} tokens (${formatPercent(item.tokenShare)} of tokens)`}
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
            title={mix.items
              .slice(maxPills)
              .map((i) => i.model)
              .join(", ")}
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
                  const isMatch = !needle || item.model.toLowerCase().includes(needle);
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
                  const isMatch = !needle || item.model.toLowerCase().includes(needle);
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
