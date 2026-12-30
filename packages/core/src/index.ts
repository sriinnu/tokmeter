/**
 * @sriinnu/tokmeter-core — Public API barrel export.
 *
 * Re-exports everything so consumers can use:
 *   import { TokmeterCore } from "@sriinnu/tokmeter-core";
 */

export type {
  AgentAttributionNode,
  AgentMissionPayload,
  ComputeAgentMissionOptions,
} from "./agents.js";
export { computeAgentMission } from "./agents.js";
export { nullMap } from "./aggregates.js";
export {
  aggregateByDate,
  aggregateByModel,
  aggregateByProject,
  aggregateByProvider,
  filterByDate,
  filterByProject,
  filterByProvider,
} from "./aggregator.js";
export type { AliasEntry, AliasMap, AliasSuggestion } from "./alias-service.js";
export {
  aliasFilePath,
  applyTagOp,
  isProjectHidden,
  loadAliases,
  mergeAliases,
  removeAlias,
  resolveProjectName,
  saveAliases,
  setAlias,
  setHidden,
  suggestAliases,
} from "./alias-service.js";
export type {
  AntigravityCreditsUsedToday,
  AntigravityModelQuota,
  AntigravitySnapshot,
} from "./antigravity-live.js";
export {
  computeCreditsUsedToday,
  pollAntigravityLiveStatus,
  pruneSnapshotHistory as pruneAntigravitySnapshotHistory,
  readLatestSnapshot as readLatestAntigravitySnapshot,
  readSnapshotHistory as readAntigravitySnapshotHistory,
} from "./antigravity-live.js";
export { type CacheEconomics, cacheActivity, cacheEconomics } from "./cache-economics.js";
export {
  ALL_CLEANERS,
  getCleaner,
  getCleaners,
} from "./cleaners/index.js";
export { UnsafeCleanupTargetError } from "./cleanup-guard.js";
export {
  CleanupService,
  cleanupPreviewDigest,
  EMPTY_FILTER_MESSAGE,
  isEmptyCleanupFilter,
} from "./cleanup-service.js";
export type {
  ConfigFieldMeta,
  DefaultRange,
  DefaultSort,
  StatuslineConfig,
  StatuslineDensity,
  StatuslineShowConfig,
  StatuslineStyle,
  UserConfig,
} from "./config-service.js";
export {
  BUILT_IN_THEME_IDS,
  CONFIG_FIELDS,
  configFilePath,
  DEFAULT_CONFIG,
  getConfigValue,
  loadConfig,
  mergeConfigs,
  STATUSLINE_DENSITIES,
  STATUSLINE_STYLES,
  saveConfig,
  setConfigValue,
} from "./config-service.js";
export type { CoverageReport, UnreadFile } from "./coverage-check.js";
export { readCoverageReports, summarizeCoverage } from "./coverage-check.js";
export type {
  BeforeHooksCommit,
  CursorHookPaths,
  CursorHookStatus,
  EnsureCursorHookResult,
  InstallResult,
  LastTurn,
  TodayTurn,
  TokenTotals,
  UninstallResult,
} from "./cursor-hook.js";
export {
  cursorHookPaths,
  cursorHookStatus,
  ensureCursorHook,
  HooksFileError,
  hookCommand,
  installCursorHook,
  resolveNodePath,
  shellQuote,
  uninstallCursorHook,
} from "./cursor-hook.js";
export { buildCursorHookScript, CURSOR_HOOK_SCRIPT_VERSION } from "./cursor-hook-script.js";
export type {
  CursorSyncOptions,
  CursorSyncResult,
  CursorSyncWindow,
  CursorTokenStatus,
} from "./cursor-sync.js";
export {
  CursorSyncError,
  cursorTokenStatus,
  cursorUsageCacheDir,
  syncCursorUsage,
} from "./cursor-sync.js";
export {
  DAEMON_PORT_ENV,
  DEFAULT_DAEMON_WS_PORT,
  type FetchDaemonJsonOptions,
  type FetchDaemonJsonResult,
  fetchDaemonJson,
  probeDaemonReady,
  readDaemonAuthHeader,
  resolveDaemonHttpBase,
  resolveDaemonWsPort,
} from "./daemon-client.js";
export {
  endOfLocalDay,
  isBeforeToday,
  isSameLocalDay,
  localDateKey,
  localDayBounds,
  startOfLocalDay,
  yesterdayDateKey,
} from "./date-utils.js";
export { sanitizeDataLabel } from "./display-safety.js";
export type {
  AttributeGitBranchOptions,
  GitBranchCostReport,
  GitBranchWindow,
  InspectGitBranchOptions,
} from "./git-cost.js";
export {
  attributeGitBranchCost,
  inspectGitBranch,
  renderGitCostMarkdown,
  renderGitCostText,
} from "./git-cost.js";
export { invalidateHistorySnapshot } from "./history-snapshot.js";
export type { ModelRateCard, ModelRatesResponse, Rate } from "./model-rates.js";
export { computeModelRates } from "./model-rates.js";
export type {
  CoverageSpan,
  CursorTurnJournalOptions,
  CursorTurnJournalResult,
} from "./parsers/cursor-turn-journal.js";
export {
  CURSOR_HOOK_COVERAGE_FILE,
  CURSOR_TURN_SEMANTICS,
  cursorTurnJournalDir,
  hasOpenCoverageSpan,
  parseCursorHookCoverage,
  readCursorHookCoverage,
  readCursorTurnJournal,
} from "./parsers/cursor-turn-journal.js";
export type { CursorUsageCsvParse, CursorUsageRow } from "./parsers/cursor-usage-csv.js";
export {
  mergeCursorUsageCsvs,
  parseCursorUsageCsv,
  readCursorUsageCsvDir,
} from "./parsers/cursor-usage-csv.js";
export {
  ALL_PARSERS,
  ALL_PROVIDER_IDS,
  createParsers,
  getParser,
  getParsers,
} from "./parsers/index.js";
export { getReaderMetrics } from "./parsers/utils/reader-metrics.js";
export { flushRecordCacheWrites } from "./parsers/utils/record-cache.js";
export {
  clearRecordCache,
  flushAllRecordCaches,
  invalidateRecordCache,
  peekCachedRecords,
  peekLoadedCachedRecords,
} from "./parsers/utils.js";
export type { PriceFlag, PricingSource, PricingSourceTier } from "./pricing.js";
export {
  getKoshaRegistryMtime,
  maybeBackgroundRefresh,
  PricingService,
  refreshKoshaRegistry,
} from "./pricing.js";
export {
  hasBillableTokens,
  isOpaqueModel,
  isUnpricedRecordCandidate,
} from "./pricing-enrichment.js";
export { ensurePrivateDirectory, readPrivateFileUtf8, writePrivateFile } from "./private-files.js";
export type {
  ModelFamily,
  ProjectModelEntryLike,
  ProjectModelMixItem,
  ProjectModelMixSummary,
} from "./project-models.js";
export {
  classifyModelFamily,
  computeMatchedModelTotals,
  formatTopProjectModels,
  projectMatchesModelFilter,
  summarizeProjectModels,
} from "./project-models.js";
export {
  canonicalizeProjectName,
  projectMatchKey,
  projectNameIncludes,
  projectNamesMatch,
} from "./project-name.js";
export type { QuotaAgent, QuotaSample, QuotaVerdict, QuotaWindow } from "./quota.js";
export {
  claudeCodeQuota,
  getQuota,
  quotaWindows,
  readCodexQuota,
  readGrokBotQuota,
  recordQuotaSamples,
  windowLabel,
} from "./quota.js";
export type {
  BuildReceiptOptions,
  ReceiptAlternative,
  ReceiptData,
  ReceiptModelRow,
  ReceiptProjectRow,
  ReceiptProviderRow,
  ReceiptStyle,
} from "./receipt.js";
export {
  buildReceiptData,
  renderReceiptMarkdown,
  renderReceiptSvg,
  renderReceiptText,
} from "./receipt.js";
export { relayIssues } from "./relay-integrity.js";
export {
  inspectRelayGap,
  type RelayCatchupOptions,
  type RelayGapInfo,
  STREAMING_GAP_THRESHOLD_DAYS,
} from "./relay-loader.js";
export { UnsafeArchiveError } from "./restore-guard.js";
export * from "./session-health.js";
export { computeStatbarSignals } from "./signals.js";
export {
  computeSubagentShare,
  type SubagentShareBasis,
  type SubagentShareInput,
  type SubagentShareResult,
} from "./subagent-share.js";
export {
  invalidateSummaryCache,
  loadSummaryCache,
  saveSummaryCache,
} from "./summary-cache.js";
export type { StatuslinePalette, Theme, ThemeColors } from "./themes.js";
export {
  BUILT_IN_THEMES,
  getConfigPath,
  getTheme,
  isNerdFontEnabled,
  listThemeIds,
  listThemes,
  loadUserTheme,
  resolveStatuslinePalette,
} from "./themes.js";
export {
  computeTimeOfDayProfile,
  TIME_OF_DAY_MIN_DAYS,
  TIME_OF_DAY_WINDOW_DAYS,
} from "./time-of-day.js";
export { peekTodayJournalRecords } from "./today-journal.js";
export { TokmeterCore } from "./tokmeter-core.js";
export type {
  BackupInfo,
  CleanupFilter,
  CleanupOptions,
  CleanupPreview,
  CleanupResult,
  CleanupTarget,
  CompactionTelemetry,
  DailyEntry,
  ModelSummary,
  PartialFileWarning,
  ProjectSummary,
  ProviderId,
  ProviderSummary,
  RelayCatchupProgress,
  RestoreResult,
  ScanMeta,
  ScanOptions,
  ScanWarning,
  SessionCleaner,
  SessionParser,
  StatbarSignals,
  TimeOfDayBlock,
  TimeOfDayProfile,
  TokenRecord,
  TokmeterConfig,
  TokmeterStats,
  TokmeterSummary,
  UsageMetricProvenance,
  UsageProvenance,
  UsageTelemetrySource,
} from "./types.js";
export type { DerivedUsage, UsageBreakdown } from "./usage.js";
export { deriveUsage, sumUsage } from "./usage.js";
