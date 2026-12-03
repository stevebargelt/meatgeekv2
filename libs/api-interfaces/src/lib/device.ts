/**
 * BBQ device information and configuration
 */
export interface Device {
  id: string;
  userId: string;
  name: string;
  model: string;
  location?: string;
  lastSeen?: string;
  isActive: boolean;
  configuration?: DeviceConfiguration;
  firmware?: {
    version: string;
    updateAvailable: boolean;
  };
  /**
   * HAR-130: when the owner claimed the device with its claim code (ISO-8601
   * UTC). Absent on a device registered through `POST /devices` before HAR-145
   * removed it.
   */
  claimedAt?: string;
  /**
   * HAR-143 (goal HAR-130): whether the device is connected to IoT Hub and
   * when the hub last heard from it, read live from the device's twin on every
   * `GET /devices` and `GET /devices/{id}`. Never stored. The other routes that
   * return a Device leave it out.
   */
  connection?: DeviceConnection;
  /**
   * #297: the Device's state and its latest Reading's time, worked out on
   * every `GET /devices` and `GET /devices/{id}`. Never stored. The other
   * routes that return a Device leave it out.
   */
  liveness?: DeviceLiveness;
}

/** #297: a Device's state (GLOSSARY.md). */
export type DeviceState = 'live' | 'online' | 'offline';

/**
 * #297: `state` is absent when MeatGeek does not know ("Status unknown").
 * `latestReadingAt` is the latest Reading's own timestamp since the claim, or
 * `null` when there is none or the Readings could not be read.
 */
export interface DeviceLiveness {
  state?: DeviceState;
  latestReadingAt: string | null;
}

/** HAR-143: what IoT Hub says about a device's connection. */
export type DeviceConnectionState = 'connected' | 'disconnected' | 'unknown';

/**
 * HAR-143: a device's connection, from its IoT Hub twin: `state` from the
 * top-level `connectionState`; `lastActivityAt` the later of the top-level
 * `lastActivityTime` and the device's last reported-properties write
 * (`properties.reported.$metadata.$lastUpdated`). `unknown` with
 * `lastActivityAt: null` when the twin could not be read (no twin, a failure,
 * a timeout).
 */
export interface DeviceConnection {
  state: DeviceConnectionState;
  /** ISO-8601 UTC; `null` when the hub has never heard from the device. */
  lastActivityAt: string | null;
}

export interface DeviceConfiguration {
  temperatureUnit: 'fahrenheit' | 'celsius';
  pollingInterval: number; // seconds
}

/**
 * HAR-130: the body of `POST /devices/claim`, since HAR-145 the only way a
 * device gets an owner (`POST /devices` is removed). `claimCode` is the code the
 * device shows (`XXXX-XXXX-XXXX`); case, hyphens and spaces do not matter.
 * `model` defaults to `"MeatGeek"`.
 */
export interface ClaimDeviceRequest {
  deviceId: string;
  claimCode: string;
  name: string;
  model?: string;
  location?: string;
  configuration?: Partial<DeviceConfiguration>;
}

export interface UpdateDeviceRequest {
  name?: string;
  location?: string;
  configuration?: Partial<DeviceConfiguration>;
}

/**
 * Device status from hardware controller
 */
export interface DeviceStatus {
  deviceId: string;
  timestamp: string;
  currentTemps: {
    smoker: number;
    food1?: number;
    food2?: number;
    food3?: number;
    food4?: number;
  };
  systemHealth: {
    cpuUsage: number;
    memoryUsage: number;
    diskUsage: number;
    networkStatus: 'connected' | 'disconnected';
  };
}

/**
 * Device telemetry batch for efficient uploads
 */
export interface DeviceTelemetryBatch {
  deviceId: string;
  batchId: string;
  startTime: string;
  endTime: string;
  readings: Array<{
    timestamp: string;
    smokerTemp?: number;
    food1Temp?: number;
    food2Temp?: number;
    food3Temp?: number;
    food4Temp?: number;
  }>;
  metadata: {
    cookId?: string;
    sampleRate: number; // seconds
    compressionType?: 'none' | 'gzip';
  };
}
