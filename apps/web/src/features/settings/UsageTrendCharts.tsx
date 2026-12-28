import { Banner, Button, cn, Dot, SkeletonRows } from "@guildsrun/ui";
import { useOrgUsageTrend } from "../../api/queries/org";
import { useIdentity } from "../../app/identity";
import {
  collectionStartLabel,
  failedRunsChart,
  spendChart,
  tokensChart,
  type TrendChart,
  type TrendChartDay,
} from "./usageTrend";

const barTone = {
  input: "bg-signal",
  output: "bg-plum",
  spend: "bg-tide",
  failures: "bg-alert",
} as const satisfies Record<TrendChart["series"][number]["tone"], string>;

const noDataHatch =
  "bg-[repeating-linear-gradient(135deg,var(--rule)_0_2px,transparent_2px_6px)]";

/**
 * Tokens, known spend and failed runs of the agents in the guilds the operator can see, over the
 * last 30 UTC days. It loads apart from the rest of the page, and a failed load is retried alone.
 */
export function UsageTrendCharts() {
  const { user, org } = useIdentity();
  const trend = useOrgUsageTrend(org.id, user.id);
  return (
    <>
      <p className="text-sm text-fg-2">
        The last 30 UTC days, including today, which is still in progress. Counts the agents in
        guilds you can see. The Studio coach, the Builder and deleted guilds are left out, so the
        figures can differ from the lifetime totals above.
      </p>
      {trend.isPending ? (
        <SkeletonRows rows={6} label="Loading daily usage" />
      ) : trend.isError ? (
        <Banner
          tone="error"
          title="Couldn't load daily usage"
          meta={trend.error.message}
          action={
            <Button
              variant="outline"
              size="sm"
              disabled={trend.isFetching}
              onClick={() => void trend.refetch()}
            >
              Retry
            </Button>
          }
        />
      ) : (
        <>
          <p className="text-sm text-muted">
            History starts on {collectionStartLabel(trend.data.collection_started_at)} (UTC).
            Earlier days are unavailable, and that first day is partial.
          </p>
          <TrendFigure chart={tokensChart(trend.data.days)} />
          <TrendFigure chart={spendChart(trend.data.days)} />
          <TrendFigure chart={failedRunsChart(trend.data.days)} />
        </>
      )}
    </>
  );
}

type TrendFigureProps = { chart: TrendChart };

/** One chart: its totals in words, its bars, what its marks mean, and its daily values as a table. */
function TrendFigure({ chart }: TrendFigureProps) {
  const first = chart.days[0]?.label ?? "";
  const last = chart.days.at(-1)?.label ?? "";
  return (
    <figure className="flex min-w-0 flex-col gap-3 rounded-xl bg-surface p-4">
      <figcaption className="flex flex-col gap-0.5">
        <h3 className="text-md font-semibold">{chart.title}</h3>
        <span className="text-sm text-fg-2">{chart.summary}</span>
      </figcaption>
      <div
        role="img"
        aria-label={`${chart.title} per UTC day, ${first} to ${last}, today in progress. Highest day: ${chart.peakText}. ${chart.summary}`}
        className="flex min-w-0 flex-col gap-1"
      >
        <span className="font-mono text-2xs text-muted">{chart.peakText}</span>
        <div className="flex h-32 items-stretch gap-px border-b border-rule sm:gap-1">
          {chart.days.map((day) => (
            <DayColumn key={day.date} day={day} chart={chart} />
          ))}
        </div>
        <div className="flex justify-between gap-2 text-2xs text-muted">
          <span>{first}</span>
          <span>{last}, in progress</span>
        </div>
      </div>
      <TrendLegend chart={chart} />
      <DailyValues chart={chart} />
    </figure>
  );
}

type DayColumnProps = { day: TrendChartDay; chart: TrendChart };

/** One day's bars, scaled to the chart's peak; hatched when the day has no figures. */
function DayColumn({ day, chart }: DayColumnProps) {
  const title = `${day.label} (${day.status}): ${chart.series.map((series, index) => `${series.label} ${day.texts[index]}`).join("; ")}`;
  if (day.values === null) {
    return <div title={title} className={cn("min-w-0 flex-1", noDataHatch)} />;
  }
  return (
    <div title={title} className="relative flex min-w-0 flex-1 items-end pt-2">
      {day.isIncomplete ? (
        <Dot size="sm" tone="ochre" className="absolute top-0 left-1/2 -translate-x-1/2" />
      ) : null}
      {day.values.map((value, index) => {
        const series = chart.series[index];
        return series && value > 0 ? (
          <div
            key={series.label}
            className={cn("min-h-0.5 min-w-0 flex-1", barTone[series.tone], day.isInProgress && "opacity-60")}
            style={{ height: `${(value / chart.peak) * 100}%` }}
          />
        ) : (
          <div key={series?.label ?? index} className="min-w-0 flex-1" />
        );
      })}
    </div>
  );
}

function TrendLegend({ chart }: TrendFigureProps) {
  const hasUnavailableDay = chart.days.some((day) => day.values === null);
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
      {chart.series.map((series) => (
        <li key={series.label} className="flex items-center gap-1.5">
          <span aria-hidden className={cn("size-2.5", barTone[series.tone])} />
          {series.label}
        </li>
      ))}
      {chart.incompleteNote ? (
        <li className="flex items-center gap-1.5">
          <Dot aria-hidden size="sm" tone="ochre" />
          {chart.incompleteNote}
        </li>
      ) : null}
      {hasUnavailableDay ? (
        <li className="flex items-center gap-1.5">
          <span aria-hidden className={cn("size-2.5", noDataHatch)} />
          No data
        </li>
      ) : null}
    </ul>
  );
}

function DailyValues({ chart }: TrendFigureProps) {
  return (
    <details className="min-w-0 text-sm">
      <summary className="cursor-pointer font-semibold text-fg-2">
        Daily values<span className="sr-only">: {chart.title}</span>
      </summary>
      <div className="mt-2 overflow-x-auto">
        <table aria-label={`${chart.title}, daily values`} className="w-full text-left">
          <thead className="text-xs text-muted">
            <tr>
              <th scope="col" className="py-1 pr-4 font-semibold">
                Day (UTC)
              </th>
              {chart.series.map((series) => (
                <th key={series.label} scope="col" className="py-1 pr-4 font-semibold">
                  {series.label}
                </th>
              ))}
              <th scope="col" className="py-1 font-semibold">
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {chart.days.map((day) => (
              <tr key={day.date} className="border-t border-line">
                <th scope="row" className="py-1 pr-4 font-normal whitespace-nowrap">
                  {day.label}
                </th>
                {chart.series.map((series, index) => (
                  <td key={series.label} className="py-1 pr-4 font-mono text-xs">
                    {day.texts[index]}
                  </td>
                ))}
                <td className="py-1 text-muted">{day.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
