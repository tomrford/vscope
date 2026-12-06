import {
  createLivePlotEngine,
  type LivePlotEngine,
  type LivePoint,
  type LiveSeries,
} from "@vscope/liveplot";
import type { Theme } from "@vscope/shared";
import { Effect } from "effect";

// Per-channel trace colours, indexed by scope channel. Plain values rather
// than theme vars: the canvas engine needs concrete colours at runtime.
const chartColors = ["#2563eb", "#c026d3", "#059669", "#d97706", "#7c3aed"] as const;

export const channelColor = (channel: number): string =>
  chartColors[channel % chartColors.length] ?? chartColors[0];

export interface LivePlotConfig {
  readonly path: string;
  readonly labels: ReadonlyArray<string>;
  readonly mapping: ReadonlyArray<number>;
  readonly windowSeconds: number;
}

export interface MountedLivePlot {
  readonly channel: number;
  readonly engine: LivePlotEngine;
}

const engines = new Map<number, LivePlotEngine>();
let activePath: string | null = null;
let channelHistory: Array<Array<LivePoint>> = [];
let labels: ReadonlyArray<string> = [];
let mapping: ReadonlyArray<number> = [];
let windowSeconds = 30;
let theme: Exclude<Theme, "system"> = "light";

const seriesFor = (channel: number): Array<LiveSeries> => [
  {
    id: `channel-${channel}`,
    label: labels[channel] ?? `Channel ${channel + 1}`,
    color: channelColor(channel),
    points: channelHistory[channel] ?? [],
  },
];

const configFor = (channel: number, loading = false) => ({
  series: seriesFor(channel),
  windowSecs: windowSeconds,
  paused: false,
  loading,
  emptyText: activePath === null ? "Connect a device" : "Waiting for data",
  theme,
  scrubEnabled: false,
  showGrid: true,
  showFill: false,
});

const render = (loading = false): void => {
  for (const [channel, engine] of engines) {
    engine.setConfig(configFor(channel, loading && (channelHistory[channel]?.length ?? 0) === 0));
  }
};

export const acquireLivePlot = (
  element: Element,
  channel: number,
): Effect.Effect<MountedLivePlot | null> =>
  Effect.sync(() => {
    if (!(element instanceof HTMLCanvasElement)) return null;
    const container = element.parentElement;
    if (!(container instanceof HTMLElement)) return null;

    const engine = createLivePlotEngine(
      element,
      container,
      configFor(channel, activePath !== null),
    );
    engines.set(channel, engine);
    return { channel, engine };
  });

export const releaseLivePlot = (mounted: MountedLivePlot | null): Effect.Effect<void> =>
  Effect.sync(() => {
    if (!mounted) return;
    mounted.engine.destroy();
    if (engines.get(mounted.channel) === mounted.engine) engines.delete(mounted.channel);
  });

// Keeps channel labels, mapping and window length in step with daemon state
// without interrupting the live frame stream.
export const configureLivePlot = (config: LivePlotConfig): void => {
  const channelCount = config.labels.length;
  const continuingDevice = activePath === config.path && channelHistory.length === channelCount;
  if (!continuingDevice) {
    activePath = config.path;
    channelHistory = Array.from({ length: channelCount }, () => []);
  } else {
    for (let channel = 0; channel < channelCount; channel += 1) {
      if (mapping[channel] !== config.mapping[channel]) channelHistory[channel] = [];
    }
  }
  labels = config.labels;
  mapping = config.mapping;
  windowSeconds = Math.max(1, config.windowSeconds);
  render(channelHistory.every((points) => points.length === 0));
};

export const ingestLiveFrame = (values: ReadonlyArray<number> | null): void => {
  const channelCount = Math.max(labels.length, values?.length ?? 0);
  while (channelHistory.length < channelCount) channelHistory.push([]);

  const at = Date.now() / 1000;
  const cutoff = at - windowSeconds - 1;

  if (values !== null) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      const value = values[channel];
      if (value === undefined || !Number.isFinite(value)) continue;
      channelHistory[channel]?.push({ time: at, value });
    }
  }

  for (const points of channelHistory) {
    let firstVisible = 0;
    while (firstVisible < points.length && (points[firstVisible]?.time ?? at) < cutoff) {
      firstVisible += 1;
    }
    if (firstVisible > 0) points.splice(0, firstVisible);
  }

  render(values === null);
};

export const resetLivePlot = (): void => {
  activePath = null;
  channelHistory = [];
  labels = [];
  mapping = [];
  render();
};

export const setLivePlotTheme = (nextTheme: Exclude<Theme, "system">): void => {
  theme = nextTheme;
  render();
};
