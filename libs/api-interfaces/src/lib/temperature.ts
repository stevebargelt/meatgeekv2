/**
 * Temperature reading from a BBQ device
 */
export interface TemperatureReading {
  deviceId: string;
  timestamp: string; // ISO 8601 datetime
  cookId?: string;
  smokerTemp?: number;
  food1Temp?: number;
  food2Temp?: number;
  food3Temp?: number;
  food4Temp?: number;
}

/**
 * Response for temperature history queries.
 *
 * Paged by continuation token, not offset (HAR-75): an offset re-charges every
 * skipped reading and an exact `total` needs a separate COUNT query. To read
 * the next page, send `continuationToken` back unchanged; it is present exactly
 * when `hasMore` is true.
 */
export interface TemperatureHistoryResponse {
  readings: TemperatureReading[];
  /** The page size applied. */
  limit: number;
  hasMore: boolean;
  /** Opaque cursor for the next page; absent when `hasMore` is false. */
  continuationToken?: string;
}
