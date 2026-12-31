import type { DailyEntry } from "@sriinnu/tokmeter";
import { Box, Text, useStdout } from "ink";
import { Heatmap } from "../components/Heatmap.js";
import { Sparkline } from "../components/Sparkline.js";
import { formatNum, getStdoutColumns } from "../format.js";
import { T } from "../theme.js";

interface DailyViewProps {
  daily: DailyEntry[];
}

export function DailyView({ daily }: DailyViewProps) {
  const { stdout } = useStdout();
  const columns = getStdoutColumns(stdout);
  const sparkWidth = Math.min(60, Math.max(20, columns - 22));

  if (daily.length === 0) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color={T.muted}>No daily data available.</Text>
      </Box>
    );
  }

  const costs = daily.map((d) => d.cost);
  const tokens = daily.map((d) => d.totalTokens);
  const heatmapData = daily.map((d) => ({ date: d.date, value: d.totalTokens }));

  return (
    <Box flexDirection="column" padding={1}>
      <Box marginBottom={1}>
        <Text bold color={T.accent}>
          ━━ Daily Summary ━━
        </Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Daily Cost</Text>
        <Sparkline data={costs} label="Cost" width={sparkWidth} />
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Daily Tokens</Text>
        <Sparkline data={tokens} label="Tokens" width={sparkWidth} />
      </Box>

      <Heatmap data={heatmapData} weeks={20} />

      <Box marginTop={1} flexDirection="column">
        <Text bold>Recent Days</Text>
        {daily.slice(-14).map((d, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static data order
          <Box key={i} flexDirection="row">
            <Text color={T.muted}>{d.date}</Text>
            <Text>
              {" "}
              {formatNum(d.totalTokens)} tokens | ${d.cost.toFixed(2)} | {d.records} records
            </Text>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
