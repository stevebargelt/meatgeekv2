import { getCosmosAdapter } from '../../shared/cosmos/cosmos-adapter';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { storedCookRules } from './active-cook/active-cook';

/**
 * The repository wired to the shared adapter's cooks container and the Active
 * Cook module's answers about a stored cook (#667: the repository imports no
 * Cook rule). Both the cooks handlers and (through the adapter) the health
 * probe reach Cosmos through this same client/credential/database/container —
 * a green health check cannot diverge from the handlers' real path.
 */
export function getCooksRepository(): CooksRepository {
  return new CooksRepository(getCosmosAdapter().getCooksContainer(), storedCookRules);
}
