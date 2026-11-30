/**
 * The per-probe cook this library's business logic was written for: the
 * contract's Cook (#362) plus the fields it no longer carries (`meatType`,
 * `weight`, per-probe `targetTemps`, `maxTemps`). No app imports this library;
 * it keeps these shapes until its logic moves to Cuts and Milestones (#294).
 */
import type {
  Cook as ContractCook,
  StartCookRequest as ContractStartCookRequest,
  TargetTemperatures,
  UpdateCookRequest as ContractUpdateCookRequest,
} from '@meatgeekv2/api-interfaces';

interface PerProbeFields {
  meatType?: string;
  weight?: number;
  targetTemps?: TargetTemperatures;
}

export type Cook = ContractCook & PerProbeFields & { maxTemps?: TargetTemperatures };

export type StartCookRequest = Omit<ContractStartCookRequest, 'smokerTarget' | 'cuts'> &
  PerProbeFields & { meatType: string };

export type UpdateCookRequest = ContractUpdateCookRequest & { targetTemps?: TargetTemperatures };
