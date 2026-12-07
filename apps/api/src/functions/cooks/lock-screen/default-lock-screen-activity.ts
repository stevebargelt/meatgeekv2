import { getSharedApnsClient } from '../../../shared/apns/shared-client';
import { getPushTokensRepository } from '../../../shared/cosmos/push-tokens-repository';
import { getCooksRepository } from '../get-cooks-repository';
import { deviceTemperatureUnit } from '../temperature-unit';
import { activityRestartAfterMs } from './cook-activity-restart';
import {
  lockScreenActivity,
  type LockScreenActivity,
  type LockScreenLogger,
} from './lock-screen-activity';

/**
 * #829 — the one production wiring of the Lock-screen Activity: the shared
 * APNs client, the push-tokens and cooks repositories, the Device's unit
 * (`deviceTemperatureUnit`), the real clock, and the invocation's logger.
 * Nothing here is reached until a call needs it, so importing a handler
 * reads no settings.
 */
export function defaultLockScreenActivity(logger: LockScreenLogger): LockScreenActivity {
  return lockScreenActivity({
    getApns: getSharedApnsClient,
    listPushTokens: async userId => (await getPushTokensRepository().listTokens(userId)).tokens,
    temperatureUnitOf: deviceTemperatureUnit,
    getStoredCook: (userId, cookId) => getCooksRepository().getStoredCook(userId, cookId),
    restartAfterMs: () => activityRestartAfterMs(process.env),
    now: () => new Date(),
    logger,
  });
}
