import { createContext, type ReactNode, useContext, useMemo } from "react";
import { type LiveData, useLiveData } from "../hooks/useLiveData.js";
import { useTokmeterData } from "../hooks/useTokmeterData.js";

export type SummaryState = ReturnType<typeof useTokmeterData>;

export interface DashboardData extends SummaryState {
  live: LiveData;
}

const SummaryContext = createContext<SummaryState | null>(null);
const LiveContext = createContext<LiveData | null>(null);

/**
 * One summary poller (15s) and one live poller (2s) for the whole app, kept
 * in separate contexts so 2s live ticks never re-render heavy ledger pages.
 */
export function DataProvider({ children }: { children: ReactNode }) {
  const summary = useTokmeterData();
  const live = useLiveData();

  const summaryValue = useMemo<SummaryState>(
    () => ({
      data: summary.data,
      loading: summary.loading,
      error: summary.error,
      warning: summary.warning,
      lastLoadedAt: summary.lastLoadedAt,
      source: summary.source,
      refreshing: summary.refreshing,
      retry: summary.retry,
    }),
    [
      summary.data,
      summary.loading,
      summary.error,
      summary.warning,
      summary.lastLoadedAt,
      summary.source,
      summary.refreshing,
      summary.retry,
    ]
  );

  const liveValue = useMemo<LiveData>(
    () => ({
      status: live.status,
      aggregated: live.aggregated,
      lastUpdate: live.lastUpdate,
    }),
    [live.status, live.aggregated, live.lastUpdate]
  );

  return (
    <SummaryContext.Provider value={summaryValue}>
      <LiveContext.Provider value={liveValue}>{children}</LiveContext.Provider>
    </SummaryContext.Provider>
  );
}

export function useSummaryData(): SummaryState {
  const value = useContext(SummaryContext);
  if (!value) throw new Error("useSummaryData must be used inside <DataProvider>");
  return value;
}

export function useLiveDataContext(): LiveData {
  const value = useContext(LiveContext);
  if (!value) throw new Error("useLiveDataContext must be used inside <DataProvider>");
  return value;
}

export function useDashboardData(): DashboardData {
  const summary = useSummaryData();
  const live = useLiveDataContext();
  return useMemo(() => ({ ...summary, live }), [summary, live]);
}
