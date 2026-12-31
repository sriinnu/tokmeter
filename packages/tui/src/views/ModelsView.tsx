import type { ModelSummary } from "@sriinnu/tokmeter";
import { Box, Text, useStdout } from "ink";
import { BarChart } from "../components/BarChart.js";
import { formatNum, getStdoutColumns, truncateLabel } from "../format.js";
import { T } from "../theme.js";

interface ModelsViewProps {
  models: ModelSummary[];
  totalCost: number;
}

export function ModelsView({ models, totalCost }: ModelsViewProps) {
  const { stdout } = useStdout();
  const columns = getStdoutColumns(stdout);
  const modelColWidth = columns >= 96 ? 28 : 22;

  if (models.length === 0) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color={T.muted}>No model data available.</Text>
      </Box>
    );
  }

  const chartData = models.slice(0, 10).map((m) => ({
    label: truncateLabel(m.model, 18),
    value: m.cost,
    maxValue: totalCost,
  }));

  return (
    <Box flexDirection="column" padding={1}>
      <Box marginBottom={1}>
        <Text bold color={T.accent}>
          ━━ Models ━━
        </Text>
      </Box>

      <BarChart data={chartData} width={40} />

      <Box marginTop={1} flexDirection="column">
        {models.map((m, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static data order
          <Box key={i} flexDirection="row">
            <Text color={T.text}>
              {truncateLabel(m.model, modelColWidth - 1).padEnd(modelColWidth)}
            </Text>
            <Text color={T.secondary}>{truncateLabel(m.provider, 11).padEnd(12)}</Text>
            <Text>In: {formatNum(m.inputTokens).padStart(8)}</Text>
            <Text> Out: {formatNum(m.outputTokens).padStart(8)}</Text>
            <Text color={T.success}> ${m.cost.toFixed(2).padStart(8)}</Text>
            <Text color={T.muted}> {m.percentageOfTotal.toFixed(1)}%</Text>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
