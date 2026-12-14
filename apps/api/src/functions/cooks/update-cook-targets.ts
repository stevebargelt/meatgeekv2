import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import { validateCookTargets, type ValidCookTargets } from './cook-requests';
import { readJsonBody } from './cooks-http';
import {
  defaultOwnerCookCommandDeps,
  runOwnerCookCommand,
  type OwnerCookCommand,
  type OwnerCookCommandDeps,
} from './owner-cook-command';

/**
 * #240, #294 — PUT /cooks/{cookId}/targets: set, change and remove the Cuts,
 * Milestones and Smoker Target of one of the caller's RUNNING cooks.
 *
 * The body's `cuts` is the cook's whole set of Cuts after the save, and
 * `smokerTarget` its Smoker Target (left out: cleared), with the rules POST
 * /cooks applies. Saves are not merged, so the last save wins.
 *
 * The save is the Active Cook module's Cuts edited
 * (./active-cook/active-cook.ts): an edited Milestone (temperature, or its
 * Cut's Food Port) is pending again. A new Smoker Target joins the Smoker
 * Target history at the server's clock and makes Smoker Ready pending again
 * (#368); a save without one clears the current Smoker Target and keeps the
 * history. A Milestone already met is
 * reached under the ordinary rule, on the next two readings. A save that
 * changes nothing writes nothing.
 *
 * Order of checks, those of every Owner command on an Active Cook
 * (./owner-cook-command.ts, #950): 400 on the body before any Cosmos call; the
 * cook is point-read in the caller's partition (404 when absent, including
 * another user's cook); a cook that is not running is 409 COOK_NOT_ACTIVE; its
 * device must be the caller's (403 DEVICE_NOT_OWNED). The write is a
 * read-then-replace with If-Match (CooksRepository.updateActiveCook), so it
 * cannot undo a concurrent stop or a write of the target rule: on a 412 it
 * reads the cook again and re-arms against the new version. A cook stopped in
 * between is 409.
 *
 * #760: a save that changes the cook sends its owner `cook_changed`
 * (./active-cook/active-cook-write.ts), so an open web Cook page reads it
 * again; the iOS live screen reads it again after each pushed reading. No
 * device twin change: the device does not know the targets.
 */

export type UpdateCookTargetsDeps = OwnerCookCommandDeps;

// Built per request, not once at load: a module-level literal is a static
// mutant Stryker's Jest runner cannot kill (#950).
const updateCookTargets = (): OwnerCookCommand<ValidCookTargets> => ({
  operation: 'updateCookTargets',
  validate: async request => {
    const parsed = await readJsonBody(request);
    return parsed
      ? validateCookTargets(parsed.body)
      : { ok: false, message: 'Request body must be valid JSON' };
  },
  event: (targets, at) => ({
    kind: 'cutsEdited',
    cuts: targets.cuts,
    smokerTarget: targets.smokerTarget,
    at,
  }),
  notActiveMessage: 'Targets can be changed only on a running cook',
  // Cuts edited names no Milestone or Alarm: it is never unknown.
  unknownTarget: 'notActive',
  failedMessage: 'Failed to change the targets',
});

export function updateCookTargetsHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: UpdateCookTargetsDeps = defaultOwnerCookCommandDeps
): Promise<HttpResponseInit> {
  return runOwnerCookCommand(updateCookTargets(), request, context, deps);
}
