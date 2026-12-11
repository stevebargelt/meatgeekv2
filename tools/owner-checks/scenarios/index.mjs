// Every owner-check scenario, by check id. A new check is one file here plus
// its line below; docs/development/owner-checks.md says how to write one.
import s293_7 from './293.7.mjs';
import s293_18 from './293.18.mjs';
import s293_19 from './293.19.mjs';
import s823_5 from './823.5.mjs';
import s872_1 from './872.1.mjs';
import s873_1 from './873.1.mjs';

export const SCENARIOS = Object.fromEntries(
  [s293_7, s293_18, s293_19, s823_5, s872_1, s873_1].map(s => [s.id, s])
);
