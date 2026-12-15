import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';

import {
  defaultOwnerCookCommandDeps,
  runOwnerCookCommand,
  type OwnerCookCommand,
  type OwnerCookCommandDeps,
} from './owner-cook-command';

/**
 * #294, #362 — POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge: the
 * Owner acknowledges a reached Milestone of their RUNNING cook.
 *
 * The Milestone becomes `acknowledged` at the server's clock (the Active Cook
 * module's Milestone acknowledged, ./active-cook/active-cook.ts). One that
 * carries a Smoker Target applies it at the same time: it joins the Smoker
 * Target history and becomes the cook's Smoker Target (#368), and Smoker Ready
 * is pending again when it changed. A Milestone that is pending or already
 * acknowledged changes nothing and answers 200, so a retried notification
 * action is safe; one the cook does not have is 404.
 *
 * Order of checks and the conditional write are those of every Owner command
 * on an Active Cook (./owner-cook-command.ts, #950).
 *
 * #734: the acknowledge that changed the Milestone sends `cook_changed` to the
 * caller, the cook's owner, so their open Cook pages read the cook again. One
 * that changed nothing sends nothing.
 */

export type AcknowledgeMilestoneDeps = OwnerCookCommandDeps;

// Built per request, not once at load: a module-level literal is a static
// mutant Stryker's Jest runner cannot kill (#950).
const acknowledgeMilestone = (): OwnerCookCommand<string> => ({
  operation: 'acknowledgeMilestone',
  validate: request => {
    const milestoneId = request.params['milestoneId'];
    return milestoneId && milestoneId.trim().length > 0
      ? { ok: true, value: milestoneId }
      : { ok: false, message: 'Missing required path parameter: milestoneId' };
  },
  event: (milestoneId, at) => ({ kind: 'milestoneAcknowledged', milestoneId, at }),
  notActiveMessage: 'A Milestone can be acknowledged only on a running cook',
  unknownTarget: { status: 404, message: 'Milestone not found' },
  failedMessage: 'Failed to acknowledge the Milestone',
});

export function acknowledgeMilestoneHandler(
  request: HttpRequest,
  context: InvocationContext,
  deps: AcknowledgeMilestoneDeps = defaultOwnerCookCommandDeps
): Promise<HttpResponseInit> {
  return runOwnerCookCommand(acknowledgeMilestone(), request, context, deps);
}
