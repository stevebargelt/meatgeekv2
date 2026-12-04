/**
 * #517: every way a request's `cuts` is refused, with the exact 400 message,
 * and the `cuts` at the edges of those rules that must be accepted. Both
 * requests that carry Cuts (POST /cooks and PUT /cooks/{cookId}/targets, the
 * Cut edit) run the same validation, so both specs run these tables through
 * their handler. Each value is sent as JSON, so it holds only what JSON can.
 */

/** One valid Cut with one valid Milestone; each case changes one thing. */
export const CUT = {
  id: 'cut-1',
  name: 'Brisket',
  meatType: 'brisket',
  weight: 12,
  foodPort: 1,
  milestones: [{ id: 'wrap', temperature: 165, action: 'Wrap', smokerTarget: 250 }],
};

const MILESTONE = CUT.milestones[0];

function withMilestone(patch: Record<string, unknown>): Record<string, unknown> {
  return { ...CUT, milestones: [{ ...MILESTONE, ...patch }] };
}

function without<T extends object>(value: T, key: keyof T & string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
}

/** [what is wrong, the `cuts` sent, the 400 message]. */
export const CUT_REJECTIONS: ReadonlyArray<readonly [string, unknown, string]> = [
  // The request's shape (cook-requests.ts), checked before the rules.
  ['cuts not a list', {}, 'cuts must be a list'],
  ['cuts null', null, 'cuts must be a list'],
  ['cuts a string', 'brisket', 'cuts must be a list'],
  ['a Cut that is null', [null], 'cuts: each Cut must be an object'],
  ['a Cut that is a list', [[CUT]], 'cuts: each Cut must be an object'],
  ['a Cut that is a string', ['brisket'], 'cuts: each Cut must be an object'],
  ['a Cut with an unknown field', [{ ...CUT, colour: 'red' }], 'cuts: colour is not a Cut field'],
  [
    'a Cut without a Milestone list',
    [without(CUT, 'milestones')],
    'cuts: each Cut needs a list of Milestones',
  ],
  [
    'a Cut whose Milestones are not a list',
    [{ ...CUT, milestones: {} }],
    'cuts: each Cut needs a list of Milestones',
  ],
  [
    'a Milestone that is null',
    [{ ...CUT, milestones: [null] }],
    'cuts: each Milestone must be an object',
  ],
  [
    'a Milestone that is a list',
    [{ ...CUT, milestones: [[MILESTONE]] }],
    'cuts: each Milestone must be an object',
  ],
  [
    'a Milestone with an unknown field',
    [withMilestone({ note: 'x' })],
    'cuts: note is not a Milestone field',
  ],
  [
    'a second Cut with an unknown field',
    [CUT, { ...CUT, id: 'cut-2', foodPort: 2, milestones: [], colour: 'red' }],
    'cuts: colour is not a Cut field',
  ],

  // The Cut rules (milestone-rule.ts invalidCuts).
  ['a Cut without an id', [without(CUT, 'id')], 'cuts: Each Cut needs a unique id'],
  ['a Cut with a number id', [{ ...CUT, id: 7 }], 'cuts: Each Cut needs a unique id'],
  ['a Cut with an empty id', [{ ...CUT, id: '' }], 'cuts: Each Cut needs a unique id'],
  ['a Cut with a blank id', [{ ...CUT, id: '  ' }], 'cuts: Each Cut needs a unique id'],
  [
    'two Cuts with one id',
    [CUT, { ...CUT, foodPort: 2, milestones: [] }],
    'cuts: Each Cut needs a unique id',
  ],
  ['a Cut without a name', [without(CUT, 'name')], 'cuts: Each Cut needs a name'],
  ['a Cut with a number name', [{ ...CUT, name: 7 }], 'cuts: Each Cut needs a name'],
  ['a Cut with a blank name', [{ ...CUT, name: '  ' }], 'cuts: Each Cut needs a name'],
  [
    'a Cut without a kind of meat',
    [without(CUT, 'meatType')],
    'cuts: Each Cut needs a kind of meat',
  ],
  [
    'a Cut with a number kind of meat',
    [{ ...CUT, meatType: 7 }],
    'cuts: Each Cut needs a kind of meat',
  ],
  [
    'a Cut with a blank kind of meat',
    [{ ...CUT, meatType: ' ' }],
    'cuts: Each Cut needs a kind of meat',
  ],
  ['a Cut weight of 0', [{ ...CUT, weight: 0 }], 'cuts: A Cut weight must be a positive number'],
  [
    'a Cut weight below 0',
    [{ ...CUT, weight: -1 }],
    'cuts: A Cut weight must be a positive number',
  ],
  [
    'a Cut weight that is a string',
    [{ ...CUT, weight: '12' }],
    'cuts: A Cut weight must be a positive number',
  ],
  // JSON has no Infinity or NaN: a client that sends one sends null.
  [
    'a Cut weight that is null',
    [{ ...CUT, weight: null }],
    'cuts: A Cut weight must be a positive number',
  ],
  [
    'a Cut without a Food Port',
    [without(CUT, 'foodPort')],
    'cuts: A Cut Food Port must be 1, 2, 3 or 4',
  ],
  ['a Cut on Food Port 0', [{ ...CUT, foodPort: 0 }], 'cuts: A Cut Food Port must be 1, 2, 3 or 4'],
  ['a Cut on Food Port 5', [{ ...CUT, foodPort: 5 }], 'cuts: A Cut Food Port must be 1, 2, 3 or 4'],
  // A fraction, not a decimal literal: no-inline-fixtures.spec.ts reads every
  // non-spec file here and takes a decimal literal for canned telemetry.
  [
    'a Cut on Food Port 1.5',
    [{ ...CUT, foodPort: 3 / 2 }],
    'cuts: A Cut Food Port must be 1, 2, 3 or 4',
  ],
  [
    'a Cut on Food Port "1"',
    [{ ...CUT, foodPort: '1' }],
    'cuts: A Cut Food Port must be 1, 2, 3 or 4',
  ],
  [
    'two Cuts on one Food Port',
    [CUT, { ...CUT, id: 'cut-2', milestones: [] }],
    'cuts: Food Port 1 has more than one Cut',
  ],

  // The Milestone rules (milestone-rule.ts invalidCuts).
  [
    'a Milestone without an id',
    [{ ...CUT, milestones: [without(MILESTONE, 'id')] }],
    'cuts: Each Milestone needs a unique id',
  ],
  [
    'a Milestone with a number id',
    [withMilestone({ id: 7 })],
    'cuts: Each Milestone needs a unique id',
  ],
  [
    'a Milestone with an empty id',
    [withMilestone({ id: '' })],
    'cuts: Each Milestone needs a unique id',
  ],
  [
    'a Milestone with a blank id',
    [withMilestone({ id: ' ' })],
    'cuts: Each Milestone needs a unique id',
  ],
  [
    'two Milestones with one id in a Cut',
    [{ ...CUT, milestones: [MILESTONE, { ...MILESTONE, temperature: 203 }] }],
    'cuts: Each Milestone needs a unique id',
  ],
  [
    'two Milestones with one id in two Cuts',
    [CUT, { ...CUT, id: 'cut-2', foodPort: 2 }],
    'cuts: Each Milestone needs a unique id',
  ],
  [
    'a Milestone without a temperature',
    [{ ...CUT, milestones: [without(MILESTONE, 'temperature')] }],
    'cuts: Each Milestone needs a temperature',
  ],
  [
    'a Milestone temperature that is a string',
    [withMilestone({ temperature: '165' })],
    'cuts: Each Milestone needs a temperature',
  ],
  [
    'a Milestone temperature that is null',
    [withMilestone({ temperature: null })],
    'cuts: Each Milestone needs a temperature',
  ],
  [
    'a Milestone without an action',
    [{ ...CUT, milestones: [without(MILESTONE, 'action')] }],
    'cuts: Each Milestone needs an action',
  ],
  [
    'a Milestone with a number action',
    [withMilestone({ action: 7 })],
    'cuts: Each Milestone needs an action',
  ],
  [
    'a Milestone with a blank action',
    [withMilestone({ action: ' ' })],
    'cuts: Each Milestone needs an action',
  ],
  [
    'a Milestone Smoker Target that is a string',
    [withMilestone({ smokerTarget: '250' })],
    'cuts: A Milestone Smoker Target must be a number',
  ],
  [
    'a Milestone Smoker Target that is null',
    [withMilestone({ smokerTarget: null })],
    'cuts: A Milestone Smoker Target must be a number',
  ],
  [
    'a Milestone Smoker Target of 0',
    [withMilestone({ smokerTarget: 0 })],
    'cuts: A Milestone Smoker Target must be above 0 and at most 1000 °F',
  ],
  [
    'a Milestone Smoker Target over 1000',
    [withMilestone({ smokerTarget: 1001 })],
    'cuts: A Milestone Smoker Target must be above 0 and at most 1000 °F',
  ],

  // The lengths (cook-requests.ts), checked after the rules, on the trimmed text.
  [
    'a Cut name of 101 characters',
    [{ ...CUT, name: 'n'.repeat(101) }],
    'cuts: a Cut name must be at most 100 characters',
  ],
  [
    'a second Cut name of 101 characters',
    [CUT, { ...CUT, id: 'cut-2', foodPort: 2, milestones: [], name: 'n'.repeat(101) }],
    'cuts: a Cut name must be at most 100 characters',
  ],
  [
    'a kind of meat of 101 characters',
    [{ ...CUT, meatType: 'm'.repeat(101) }],
    'cuts: a kind of meat must be at most 100 characters',
  ],
  ['a Cut weight over 1000', [{ ...CUT, weight: 1001 }], 'cuts: a Cut weight must be at most 1000'],
];

/** [what is at an edge, the `cuts` sent]: each must be accepted. */
export const CUT_ACCEPTED: ReadonlyArray<readonly [string, unknown]> = [
  ['no Cuts', []],
  ['a Cut without a weight', [without(CUT, 'weight')]],
  ['a Cut with no Milestones', [{ ...CUT, milestones: [] }]],
  [
    'a Milestone without a Smoker Target',
    [{ ...CUT, milestones: [without(MILESTONE, 'smokerTarget')] }],
  ],
  ['a Milestone Smoker Target of 1000', [withMilestone({ smokerTarget: 1000 })]],
  ['a Milestone temperature of 0', [withMilestone({ temperature: 0 })]],
  ['a Cut weight of 1000', [{ ...CUT, weight: 1000 }]],
  [
    'a name and kind of meat of 100 characters inside spaces',
    [{ ...CUT, name: ` ${'n'.repeat(100)} `, meatType: ` ${'m'.repeat(100)} ` }],
  ],
  [
    'four Cuts, one on each Food Port, with their own ids',
    [1, 2, 3, 4].map(port => ({
      ...CUT,
      id: `cut-${port}`,
      foodPort: port,
      milestones: [{ ...MILESTONE, id: `wrap-${port}` }],
    })),
  ],
];
