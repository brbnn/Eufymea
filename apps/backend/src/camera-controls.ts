import { abortableDelay, raceWithAbort, throwIfAborted } from "./operation-control.js";

export const PTZ_DIRECTIONS = ["left", "right", "up", "down"] as const;

export function configuredCamera<D extends { getSerial(): string; getStationSerial(): string }, S extends { getSerial(): string }>(
  targetId: string, devices: D[], stations: S[],
): { device: D; station: S } | null {
  const device = devices.find((entry) => entry.getSerial() === targetId);
  const stationId = device?.getStationSerial();
  const station = stationId && stations.find((entry) => entry.getSerial() === stationId);
  return device && station ? { device, station } : null;
}

export async function discoverCamera<D extends { getSerial(): string; getStationSerial(): string }, S extends { getSerial(): string }>(
  client: { getDevices(): Promise<D[]>; getStations(): Promise<S[]> }, targetId: string, signal?: AbortSignal,
  timeoutMs = 90_000,
): Promise<{ device: D; station: S }> {
  const deadline = new AbortController();
  const stop = () => deadline.abort(signal?.reason);
  throwIfAborted(signal);
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    for (;;) {
      const [devices, stations] = await raceWithAbort(Promise.all([client.getDevices(), client.getStations()]), deadline.signal);
      const pair = configuredCamera(targetId, devices, stations);
      if (pair) return pair;
      await abortableDelay(2000, deadline.signal);
    }
  } catch (error) {
    throwIfAborted(signal);
    if (deadline.signal.aborted) throw new Error(`Configured camera and its paired station were not found before the discovery deadline (${timeoutMs} ms). No other camera was selected.`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
export type PtzDirectionName = (typeof PTZ_DIRECTIONS)[number];

// eufy-security-client PanTiltDirection values (verified in v3.7.2).
const PTZ_VALUES: Record<PtzDirectionName, number> = {
  left: 1,
  right: 2,
  up: 3,
  down: 4,
};

export function ptzDirectionValue(value: unknown): number {
  if (typeof value !== "string" || !PTZ_DIRECTIONS.includes(value as PtzDirectionName)) {
    throw new Error("direction must be one of: left, right, up, down");
  }
  return PTZ_VALUES[value as PtzDirectionName];
}

export type CameraSettingName =
  | "autoNightvision"
  | "motionTracking"
  | "speaker"
  | "speakerVolume"
  | "statusLed"
  | "videoStreamingQuality";

export interface NormalizedCameraSetting {
  name: CameraSettingName;
  value: boolean | number;
}

const BOOLEAN_SETTINGS = new Set<CameraSettingName>([
  "autoNightvision",
  "motionTracking",
  "speaker",
  "statusLed",
]);

const NUMBER_SETTINGS: Partial<Record<CameraSettingName, { min: number; max: number }>> = {
  speakerVolume: { min: 0, max: 100 },
  videoStreamingQuality: { min: 0, max: 3 },
};

export function normalizeCameraSetting(name: unknown, value: unknown): NormalizedCameraSetting {
  if (typeof name !== "string") throw new Error("setting name is required");
  const setting = name as CameraSettingName;
  if (BOOLEAN_SETTINGS.has(setting)) {
    if (typeof value !== "boolean") throw new Error(`${setting} must be true or false`);
    return { name: setting, value };
  }
  const range = NUMBER_SETTINGS[setting];
  if (!range) throw new Error(`unsupported camera setting: ${name}`);
  if (typeof value !== "number" || !Number.isInteger(value) || value < range.min || value > range.max) {
    throw new Error(`${setting} must be an integer from ${range.min} to ${range.max}`);
  }
  return { name: setting, value };
}

export function normalizePreset(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4) {
    throw new Error("preset must be an integer from 1 to 4");
  }
  return value - 1;
}
