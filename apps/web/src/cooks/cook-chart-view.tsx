import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { unitSymbol, type TemperatureUnit } from '../live/format';
import { PROBE_LINES, type ProbeLine, type ChartRow } from './chart-series';

/**
 * Loaded with React.lazy (cook-chart.tsx), so recharts is its own chunk and
 * only the cook detail page downloads it.
 */

/** Categorical slots 1-5 of the dataviz default palette, validated on the white card (adjacent pairs). */
const PROBE_LINE_COLORS: Record<ProbeLine, string> = {
  smoker: '#2a78d6',
  food1: '#eb6834',
  food2: '#1baf7a',
  food3: '#eda100',
  food4: '#e87ba4',
};

const LEGEND_ORDER: string[] = PROBE_LINES.map(({ label }) => label);

const CHART_HEIGHT_PX = 320;

const LABELS = Object.fromEntries(PROBE_LINES.map(c => [c.line, c.label])) as Record<
  ProbeLine,
  string
>;

function formatTime(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function CookChartView({
  rows,
  lines,
  unit,
}: {
  rows: ChartRow[];
  lines: ProbeLine[];
  unit: TemperatureUnit;
}) {
  const symbol = unitSymbol(unit);
  // A lone point has no line to draw; show it as a dot.
  const dot = rows.length < 2 ? { r: 4 } : false;
  return (
    <ResponsiveContainer width="100%" height={CHART_HEIGHT_PX}>
      <ComposedChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
        <CartesianGrid stroke="#eaeef2" vertical={false} />
        <XAxis
          dataKey="t"
          type="number"
          scale="time"
          domain={['dataMin', 'dataMax']}
          tickFormatter={formatTime}
          stroke="#59636e"
          fontSize={12}
        />
        <YAxis
          domain={['auto', 'auto']}
          tickFormatter={(value: number) => `${value}${symbol}`}
          stroke="#59636e"
          fontSize={12}
          width={56}
        />
        <Tooltip
          content={props => <ChartTooltip {...props} lines={lines} symbol={symbol} />}
        />
        {/* In PROBE_LINES order; recharts would otherwise sort the labels alphabetically. */}
        <Legend itemSorter={item => LEGEND_ORDER.indexOf(String(item.value))} />
        {lines.map(line => (
          <Area
            key={`${line}-band`}
            dataKey={(row: ChartRow) => (row[line] ? [row[line].lo, row[line].hi] : null)}
            name={`${LABELS[line]} min–max`}
            legendType="none"
            tooltipType="none"
            stroke="none"
            fill={PROBE_LINE_COLORS[line]}
            fillOpacity={0.15}
            isAnimationActive={false}
            activeDot={false}
          />
        ))}
        {lines.map(line => (
          <Line
            key={`${line}-avg`}
            className={`chart-line chart-line-${line}`}
            dataKey={(row: ChartRow) => row[line]?.avg ?? null}
            name={LABELS[line]}
            stroke={PROBE_LINE_COLORS[line]}
            strokeWidth={2}
            dot={dot}
            isAnimationActive={false}
          />
        ))}
      </ComposedChart>
    </ResponsiveContainer>
  );
}

/** At the hovered time: each Probe Line's avg, min and max, in the device's unit. */
function ChartTooltip({
  active,
  payload,
  label,
  lines,
  symbol,
}: {
  active?: boolean;
  payload?: readonly { payload?: unknown }[];
  label?: string | number;
  lines: ProbeLine[];
  symbol: string;
}) {
  const row = payload?.[0]?.payload as ChartRow | undefined;
  if (!active || !row) return null;
  return (
    <div className="chart-tooltip">
      <div className="chart-tooltip-time">{formatTime(Number(label ?? row.t))}</div>
      <table>
        <thead>
          <tr>
            <th scope="col" />
            <th scope="col">avg</th>
            <th scope="col">min</th>
            <th scope="col">max</th>
          </tr>
        </thead>
        <tbody>
          {lines
            .filter(line => row[line])
            .map(line => {
              const value = row[line] as NonNullable<ChartRow[ProbeLine]>;
              return (
                <tr key={line}>
                  <th scope="row">
                    <span
                      className="chart-swatch"
                      style={{ background: PROBE_LINE_COLORS[line] }}
                      aria-hidden="true"
                    />
                    {LABELS[line]}
                  </th>
                  <td>
                    {value.avg} {symbol}
                  </td>
                  <td>
                    {value.lo} {symbol}
                  </td>
                  <td>
                    {value.hi} {symbol}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
    </div>
  );
}
