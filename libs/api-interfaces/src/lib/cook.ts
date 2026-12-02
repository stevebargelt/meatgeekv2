export type CookStatus = 'active' | 'completed' | 'cancelled';

export interface TargetTemperatures {
  grill?: number;
  probe1?: number;
  probe2?: number;
  probe3?: number;
  probe4?: number;
}

/**
 * A channel: the smoker, or one of probes 1 to 4.
 */
export type TemperatureChannel = keyof TargetTemperatures;

/**
 * A channel that has reached its target: it read at or above the target on two
 * readings in a row. `reachedAt` is the timestamp of the second reading (the
 * device's clock), so a reading that arrives late still says when the target
 * was reached.
 */
export interface TargetReached {
  reachedAt: string;
}

/**
 * The channels that have reached their current target, keyed by channel. A
 * channel that is absent has not.
 */
export type TargetsReached = { [C in TemperatureChannel]?: TargetReached };

/**
 * Stored on a cook and never returned: per channel, the timestamp of a first
 * reading at or above its target, waiting for a second one.
 */
export type TargetsPending = { [C in TemperatureChannel]?: string };

/**
 * Stored on a cook and never returned: per channel, the `reachedAt` of the
 * reach whose alert Apple accepted for every phone (#244). A channel whose
 * `targetsReached` time differs is still to be alerted.
 */
export type TargetsAlerted = { [C in TemperatureChannel]?: string };

/** A Food Port on a Device, numbered 1 to 4 (GLOSSARY.md). */
export type FoodPort = 1 | 2 | 3 | 4;

/**
 * Where a Milestone is (#294): pending until its Cut's Food Port reads at or
 * above it on two Readings in a row, then reached, then acknowledged by the
 * Owner.
 */
export type MilestoneState = 'pending' | 'reached' | 'acknowledged';

/**
 * A Food Probe temperature for one Cut that calls for an action (GLOSSARY.md).
 * Reaching it prompts the Owner; it changes nothing by itself.
 */
export interface Milestone {
  id: string;
  /** °F. */
  temperature: number;
  /** Free text: "wrap", "spritz", "pull". */
  action: string;
  /** °F. Applied to the Cook when the Owner acknowledges the Milestone. */
  smokerTarget?: number;
  state: MilestoneState;
  /** Timestamp of the second Reading at or above the Milestone (device clock). */
  reachedAt?: string;
  acknowledgedAt?: string;
}

/** A piece of meat in a Cook, on exactly one Food Port at a time. */
export interface Cut {
  id: string;
  name: string;
  meatType: string;
  weight?: number;
  /** Unique among the Cook's Cuts. */
  foodPort: FoodPort;
  milestones: Milestone[];
}

/**
 * Stored on a Cook and never returned, keyed by Milestone id: the timestamp of
 * a first Reading at or above a pending Milestone, waiting for a second one.
 */
export type MilestonesPending = Record<string, string>;

/**
 * Stored on a Cook and never returned, keyed by Milestone id: for a Milestone
 * made pending again by an edit, the newest Reading time counted before the
 * edit. A Reading no newer than it does not count again.
 */
export type MilestonesSeen = Record<string, string>;

/**
 * One value in a Cook's Smoker Target history (#295): the temperature the
 * Owner set the Smoker to, and when (server clock). The last one is current.
 */
export interface SmokerTargetChange {
  /** °F. */
  temperature: number;
  setAt: string;
}

/**
 * Smoker Ready (GLOSSARY.md), for the current Smoker Target: pending until the
 * Smoker Probe reads inside Smoker Target ± Smoker Range on two Readings in a
 * row, then ready. Changing the Smoker Target makes it pending again. Smoker
 * out of Range (#296) is checked only once it is ready.
 */
export interface SmokerReady {
  state: 'pending' | 'ready';
  /** Timestamp of the second Reading inside the Smoker Range (device clock). */
  readyAt?: string;
  /** °F: the Smoker Probe on that Reading. */
  temperature?: number;
}

/**
 * Stored on a Cook and never returned (#295): the timestamp of a first
 * Reading inside the Smoker Range, waiting for a second one, and the newest
 * Reading time the Smoker Ready rule has looked at, inside the range or not.
 * A Reading no newer than `seen` is skipped, so a redelivered or late Reading
 * never counts, for the current Smoker Target or a new one.
 */
export interface SmokerReadyStored {
  pending?: string;
  seen?: string;
}

/**
 * Stored on a Cook and never returned (#296): the Alarm rule's excursion,
 * clear-run, newest-seen and Notification times
 * (apps/api/src/functions/cooks/alarm-rule.ts).
 */
export interface AlarmRuleStored {
  /** The first Reading of the current excursion while no Alarm is open. */
  readonly outSince?: string;
  /** The first Reading back inside while an Alarm is open. */
  readonly insideSince?: string;
  /** The newest Reading time looked at. */
  readonly seen?: string;
  /** Food Port → the first Reading without a temperature, while no Alarm is open for it. */
  readonly foodLostSince?: Readonly<Partial<Record<`${FoodPort}`, string>>>;
  /** Food Port → the first Reading back with a temperature, while an Alarm is open for it. */
  readonly foodBackSince?: Readonly<Partial<Record<`${FoodPort}`, string>>>;
  /** The newest Reading time the Food Probe Lost rule looked at. */
  readonly foodSeen?: string;
  /** Alarm id → when its last Notification was sent (server clock). */
  readonly notifiedAt?: Readonly<Record<string, string>>;
}

/** What an Alarm is about (#296). */
export type AlarmKind = 'smokerOutOfRange' | 'foodProbeLost';

/**
 * A condition on an Active Cook that needs the Owner (GLOSSARY.md, #296).
 * Open until `clearedAt`; its Notification repeats until it is acknowledged
 * or cleared. Kept on the Cook as history.
 */
export interface Alarm {
  /** Opaque: `<kind>:<raisedAt>`. One Alarm of a kind is raised at a time. */
  readonly id: string;
  readonly kind: AlarmKind;
  /** The Reading that raised it (device clock). */
  readonly raisedAt: string;
  /** °F: the Smoker Probe on that Reading. `smokerOutOfRange` only. */
  readonly temperature?: number;
  /** `foodProbeLost` only: the Food Port that stopped reading (#298). */
  readonly foodPort?: FoodPort;
  /** `foodProbeLost` only: the Cut on that Food Port when it was raised. */
  readonly cutId?: string;
  /** Server clock. */
  readonly acknowledgedAt?: string;
  /** Reading time, or server clock for a Smoker Target change or a stop. */
  readonly clearedAt?: string;
}

export interface Cook {
  id: string;
  userId: string;
  deviceId: string;
  name: string;
  status: CookStatus;
  startTime: string;
  endTime?: string;
  /**
   * The current Smoker Target, °F (#294): the last of `smokerTargets`, absent
   * when the Cook has none (never set, or cleared with PUT
   * /cooks/{cookId}/targets).
   */
  smokerTarget?: number;
  /**
   * Every Smoker Target the Owner set during the Cook, oldest first, with when
   * (#295). Clearing the Smoker Target keeps the history. The server always
   * returns it (empty when none was ever set).
   */
  smokerTargets?: SmokerTargetChange[];
  /** ±°F around the Smoker Target (#295). The server always returns it. */
  smokerRange?: number;
  /** Smoker Ready for the current Smoker Target (#295). The server always returns it. */
  smokerReady?: SmokerReady;
  /** The Cook's Cuts, with their Milestones and states (#294). */
  cuts?: Cut[];
  /** The Cook's Alarms, open and cleared, oldest first (#296). Absent when it has had none. */
  alarms?: Alarm[];
  /**
   * The APNs broadcast channel the cook's lock-screen activities subscribe to
   * (#250). Set by the server when the cook starts, or with its first reading
   * when that failed; after the cook ends the channel is deleted, and the id
   * names nothing.
   */
  liveActivityChannelId?: string;
  notes?: string;
  photos?: string[];
  rating?: number; // 1-5 stars
}

export interface StartCookRequest {
  /**
   * Client-generated cook id (a UUID, e.g. from `crypto.randomUUID()`), and the
   * idempotency key for the start. Generate it ONCE per start intent and send
   * the same id, with the same body, on every retry. A repeat returns the
   * original cook with 200 instead of creating a second one; the same id with a
   * different body is rejected with 422 `COOK_ID_REUSED`.
   */
  id: string;
  name: string;
  deviceId: string;
  /** The Smoker Target, °F. */
  smokerTarget?: number;
  /** The Cook's Cuts and their Milestones; the server sets each Milestone's state. */
  cuts?: CutRequest[];
  notes?: string;
}

/** A Milestone as the Owner writes it: the server sets its state. */
export type MilestoneRequest = Pick<Milestone, 'id' | 'temperature' | 'action' | 'smokerTarget'>;

/** A Cut as the Owner writes it, on start and on PUT /cooks/{cookId}/targets. */
export interface CutRequest extends Omit<Cut, 'milestones'> {
  milestones: MilestoneRequest[];
}

/** Body of PUT /cooks/{cookId}/targets (#294): the whole set after the save. */
export interface UpdateCookTargetsRequest {
  smokerTarget?: number;
  cuts: CutRequest[];
}

/** Body of PUT /cooks/{cookId}/smoker-target (#369): the new Smoker Target, °F. */
export interface UpdateSmokerTargetRequest {
  smokerTarget: number;
}

/** Body of PUT /cooks/{cookId}/smoker-range (#369): the new Smoker Range, ±°F. */
export interface UpdateSmokerRangeRequest {
  smokerRange: number;
}

/**
 * Request to update a cook session
 */
export interface UpdateCookRequest {
  name?: string;
  status?: CookStatus;
  notes?: string;
  rating?: number;
  endTime?: string;
}

export interface ListCooksRequest {
  userId?: string;
  /** Only cooks on this device (opaque, 1–128 characters). ANDs with `status`. */
  deviceId?: string;
  /** Only cooks in this status. ANDs with `deviceId`. */
  status?: CookStatus;
  meatType?: string;
  sortBy?: 'startTime' | 'duration' | 'rating';
  sortOrder?: 'asc' | 'desc';
  /** Page size. The API clamps it to its own maximum. */
  limit?: number;
  /** Opaque cursor from a previous page's {@link CookListResponse.continuationToken}. */
  continuationToken?: string;
  startDate?: string;
  endDate?: string;
}

/**
 * Response for cook listing.
 *
 * Pagination is by continuation token, not offset: cooks are listed as a
 * single-partition Cosmos query, where an offset re-charges every skipped
 * document and an exact `total` needs a separate COUNT query. To read the next
 * page, send `continuationToken` back unchanged; it is present exactly when
 * `hasMore` is true.
 */
export interface CookListResponse {
  cooks: Cook[];
  /** The page size actually applied (after the API's clamp). */
  limit: number;
  hasMore: boolean;
  /** Opaque cursor for the next page; absent when `hasMore` is false. */
  continuationToken?: string;
}

export interface CookSummary {
  cookId: string;
  totalDuration: number; // minutes
  averageSmokerTemp: number;
  peakSmokerTemp: number;
  temperatureStability: number; // percentage
}

/**
 * HAR-86 — one Probe Line of one {@link CookChartPoint}: the readings of that
 * Probe Line inside the bucket, reduced to their minimum, maximum and mean.
 */
export interface CookChartProbeLine {
  min: number;
  max: number;
  /** Σsum / Σn over the minute slots merged into the bucket. */
  avg: number;
}

/**
 * HAR-86 — one bucket of a {@link CookChart}. A Probe Line with no reading in the
 * bucket is absent; a bucket with no reading at all is not in `points`.
 */
export interface CookChartPoint {
  /** Bucket start, ISO 8601 (UTC). */
  t: string;
  smoker?: CookChartProbeLine;
  food1?: CookChartProbeLine;
  food2?: CookChartProbeLine;
  food3?: CookChartProbeLine;
  food4?: CookChartProbeLine;
}

/**
 * HAR-86 — `GET /cooks/{cookId}/chart`: the whole cook as at most 720 points,
 * read from the per-device, per-hour rollup documents (never the raw readings).
 */
export interface CookChart {
  cookId: string;
  deviceId: string;
  startTime: string;
  /** Present for a cook that has ended; the window is then `[startTime, endTime)`. */
  endTime?: string;
  /** Width of each bucket: 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400 or 21600. */
  bucketSeconds: number;
  /** Buckets with data, oldest first. */
  points: CookChartPoint[];
}
