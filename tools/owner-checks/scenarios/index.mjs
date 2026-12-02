// Every owner-check scenario, by check id. A new check is one file here plus
// its line below; docs/development/owner-checks.md says how to write one.
import s293_7 from './293.7.mjs';

export const SCENARIOS = Object.fromEntries([s293_7].map(s => [s.id, s]));
