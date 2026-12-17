// Every owner-check scenario, by check id. A new check is one file here plus
// its line below; docs/development/owner-checks.md says how to write one.
import s1009_3 from './1009.3.mjs';
import s823_5 from './823.5.mjs';

export const SCENARIOS = Object.fromEntries([s823_5, s1009_3].map(s => [s.id, s]));
