// Every owner-check scenario, by check id. A new check is one file here plus
// its line below; docs/development/owner-checks.md says how to write one.
import s823_5 from './823.5.mjs';

export const SCENARIOS = Object.fromEntries([s823_5].map(s => [s.id, s]));
