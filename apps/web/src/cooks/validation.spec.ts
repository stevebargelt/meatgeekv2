import type { components } from '@meatgeekv2/api-specs/types';
import {
  createApiClient,
  type Cut,
  type CutInput,
  type MilestoneInput,
  type StartCookRequest,
} from '../api/client';
import { installFetch, jsonResponse } from '../test/fakes';
import { formatElapsed } from './time';
import {
  EMPTY_START_COOK,
  cutProblemKey,
  newCut,
  targetsChange,
  toCutDrafts,
  toEditTargetsRequest,
  toSmokerRange,
  toStartCookRequest,
  toTargetsInput,
  toUpdateTargetsRequest,
  validateCuts,
  validateStartCook,
  validateTargets,
  type CutDraft,
  type TargetsInput,
} from './validation';

const ID = '0b6f1d2e-6a51-4c3e-9f6e-8a1d2c3b4a5f';

describe('validateStartCook', () => {
  it('accepts a minimal valid input', () => {
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'Ribs' })).toEqual({});
  });

  it('applies the StartCookRequest rules', () => {
    expect(validateStartCook({ ...EMPTY_START_COOK, name: ' ', smokerTarget: '-1' })).toEqual({
      name: 'Name is required.',
      smokerTarget: 'Smoker target must be a number from 0 to 1000 °F.',
    });
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', smokerTarget: 'hot' })).toEqual({
      smokerTarget: 'Smoker target must be a number from 0 to 1000 °F.',
    });
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', smokerTarget: '1000.5' })).toEqual({
      smokerTarget: 'Smoker target must be a number from 0 to 1000 °F.',
    });
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', smokerTarget: '1000' })).toEqual({});
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', smokerTarget: '0' })).toEqual({});
  });
});

describe('toStartCookRequest', () => {
  it('trims text, parses numbers and leaves blank fields out', () => {
    expect(
      toStartCookRequest(ID, 'meatgeek3', {
        ...EMPTY_START_COOK,
        name: ' Ribs ',
        smokerTarget: ' 250 ',
      })
    ).toEqual({ id: ID, deviceId: 'meatgeek3', name: 'Ribs', smokerTarget: 250 });
    expect(
      toStartCookRequest(ID, 'meatgeek3', { ...EMPTY_START_COOK, name: 'Ribs', smokerTarget: '' })
    ).toEqual({
      id: ID,
      deviceId: 'meatgeek3',
      name: 'Ribs',
    });
  });
});

const BRISKET: CutDraft = {
  key: 'cut-a',
  name: ' Brisket ',
  meatType: ' beef ',
  weight: '12.5',
  foodPort: '2',
  milestones: [
    { key: 'ms-1', temperature: '165', action: ' Wrap ', smokerTarget: '275' },
    { key: 'ms-2', temperature: '203', action: 'Pull', smokerTarget: '' },
  ],
};

describe('Cuts in the start form (#623)', () => {
  it('accepts a valid Cut, and a Cook with no Cuts', () => {
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', cuts: [BRISKET] })).toEqual({});
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', cuts: [] })).toEqual({});
  });

  it('accepts a weight of exactly 1000 lb (the API keeps it)', () => {
    const heaviest: CutDraft = { ...BRISKET, weight: '1000' };
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', cuts: [heaviest] })).toEqual({});
  });

  it('applies the CutInput and MilestoneInput rules, by field', () => {
    const bad: CutDraft = {
      key: 'c1',
      name: ' ',
      meatType: 'x'.repeat(101),
      weight: '0',
      foodPort: '',
      milestones: [{ key: 'm1', temperature: '', action: ' ', smokerTarget: '0' }],
    };
    const twin: CutDraft = {
      ...BRISKET,
      key: 'c2',
      weight: 'heavy',
      milestones: [{ key: 'm2', temperature: 'hot', action: 'Wrap', smokerTarget: '1000.1' }],
    };
    const third: CutDraft = { ...BRISKET, key: 'c3', weight: '1001', milestones: [] };
    expect(validateStartCook({ ...EMPTY_START_COOK, name: 'a', cuts: [bad, twin, third] })).toEqual(
      {
        'cuts.c1.name': 'Name is required.',
        'cuts.c1.meatType': 'Kind of meat must be at most 100 characters.',
        'cuts.c1.weight': 'Weight must be a number above 0 and at most 1000.',
        'cuts.c1.foodPort': 'Choose a Food Port.',
        'cuts.c1.milestones.m1.temperature': 'Temperature is required.',
        'cuts.c1.milestones.m1.action': 'Action is required.',
        'cuts.c1.milestones.m1.smokerTarget':
          'Smoker target must be a number above 0 and at most 1000 °F.',
        'cuts.c2.weight': 'Weight must be a number above 0 and at most 1000.',
        'cuts.c2.milestones.m2.temperature': 'Temperature must be a number.',
        'cuts.c2.milestones.m2.smokerTarget':
          'Smoker target must be a number above 0 and at most 1000 °F.',
        'cuts.c3.weight': 'Weight must be a number above 0 and at most 1000.',
        'cuts.c3.foodPort': 'Food Port 2 has more than one Cut.',
      }
    );
  });

  it("checks a celsius device's temperatures in °C", () => {
    const cut: CutDraft = {
      ...BRISKET,
      milestones: [{ key: 'm', temperature: '74', action: 'Pull', smokerTarget: '538' }],
    };
    expect(validateStartCook({ name: 'a', smokerTarget: '538', cuts: [cut] }, 'celsius')).toEqual({
      smokerTarget: 'Smoker target must be a number from -17.8 to 537.8 °C.',
      'cuts.cut-a.milestones.m.smokerTarget':
        'Smoker target must be a number above -17.8 and at most 537.8 °C.',
    });
    expect(validateStartCook({ name: 'a', smokerTarget: '537.7', cuts: [] }, 'celsius')).toEqual(
      {}
    );
  });

  it('sends each Cut and Milestone, trimmed, ids from their keys, blanks left out', () => {
    const plain: CutDraft = {
      ...BRISKET,
      key: 'cut-b',
      weight: ' ',
      foodPort: '4',
      milestones: [],
    };
    expect(
      toStartCookRequest(ID, 'meatgeek3', {
        name: 'Ribs',
        smokerTarget: '',
        cuts: [BRISKET, plain],
      })
    ).toEqual({
      id: ID,
      deviceId: 'meatgeek3',
      name: 'Ribs',
      cuts: [
        {
          id: 'cut-a',
          name: 'Brisket',
          meatType: 'beef',
          weight: 12.5,
          foodPort: 2,
          milestones: [
            { id: 'ms-1', temperature: 165, action: 'Wrap', smokerTarget: 275 },
            { id: 'ms-2', temperature: 203, action: 'Pull' },
          ],
        },
        { id: 'cut-b', name: 'Brisket', meatType: 'beef', foodPort: 4, milestones: [] },
      ],
    });
  });

  it("sends a celsius device's temperatures in °F", () => {
    const cut: CutDraft = {
      ...BRISKET,
      milestones: [{ key: 'm', temperature: '95', action: 'Pull', smokerTarget: '107.2' }],
    };
    const body = toStartCookRequest(
      ID,
      'meatgeek3',
      { name: 'Ribs', smokerTarget: '121', cuts: [cut] },
      'celsius'
    );
    expect(body.smokerTarget).toBe(249.8);
    expect(body.cuts?.[0].milestones).toEqual([
      { id: 'm', temperature: 203, action: 'Pull', smokerTarget: 225 },
    ]);
    expect(body.cuts?.[0].weight).toBe(12.5);
  });

  it('puts a new Cut on the first free Food Port', () => {
    expect(newCut('k', []).foodPort).toBe('1');
    expect(
      newCut('k', [
        { ...BRISKET, foodPort: '1' },
        { ...BRISKET, foodPort: '3' },
      ]).foodPort
    ).toBe('2');
    const all = ['1', '2', '3', '4'].map(foodPort => ({ ...BRISKET, foodPort }));
    expect(newCut('k', all).foodPort).toBe('');
  });
});

describe('the Cuts of Edit targets on the Cook page (#624)', () => {
  const STORED: Cut[] = [
    {
      id: 'cut-ribs',
      name: 'Ribs',
      meatType: 'pork',
      foodPort: 3,
      milestones: [{ id: 'm-ribs', temperature: 195, action: 'pull', state: 'pending' }],
    },
    {
      id: 'cut-flat',
      name: 'Flat',
      meatType: 'beef',
      weight: 12.5,
      foodPort: 1,
      milestones: [
        { id: 'm-pull', temperature: 203.04, action: 'pull', state: 'pending' },
        {
          id: 'm-wrap',
          temperature: 165,
          action: 'wrap',
          smokerTarget: 275,
          state: 'reached',
          reachedAt: '2026-11-20T18:00:00.000Z',
        },
      ],
    },
  ];

  it("fills the editor with the Cook's Cuts by Food Port, Milestones by temperature, in the device's unit", () => {
    expect(toCutDrafts(STORED, 'fahrenheit')).toEqual([
      {
        key: 'cut-flat',
        name: 'Flat',
        meatType: 'beef',
        weight: '12.5',
        foodPort: '1',
        milestones: [
          { key: 'm-wrap', temperature: '165', action: 'wrap', smokerTarget: '275' },
          { key: 'm-pull', temperature: '203', action: 'pull', smokerTarget: '' },
        ],
      },
      {
        key: 'cut-ribs',
        name: 'Ribs',
        meatType: 'pork',
        weight: '',
        foodPort: '3',
        milestones: [{ key: 'm-ribs', temperature: '195', action: 'pull', smokerTarget: '' }],
      },
    ]);
    const [flat] = toCutDrafts(STORED, 'celsius');
    expect(flat.milestones[0]).toMatchObject({ temperature: '73.9', smokerTarget: '135' });
    expect(toCutDrafts(undefined, 'fahrenheit')).toEqual([]);
  });

  it("sends every Cut with the Cook's Smoker Target, and an untouched temperature as stored", () => {
    for (const unit of ['fahrenheit', 'celsius'] as const) {
      const body = toUpdateTargetsRequest(
        toCutDrafts(STORED, unit),
        { smokerTarget: 250, cuts: STORED },
        unit
      );
      // Strict: a Milestone with no Smoker Target has no smokerTarget key at all.
      expect(body).toStrictEqual({
        smokerTarget: 250,
        cuts: [
          {
            id: 'cut-flat',
            name: 'Flat',
            meatType: 'beef',
            weight: 12.5,
            foodPort: 1,
            milestones: [
              { id: 'm-wrap', temperature: 165, action: 'wrap', smokerTarget: 275 },
              { id: 'm-pull', temperature: 203.04, action: 'pull' },
            ],
          },
          {
            id: 'cut-ribs',
            name: 'Ribs',
            meatType: 'pork',
            foodPort: 3,
            milestones: [{ id: 'm-ribs', temperature: 195, action: 'pull' }],
          },
        ],
      });
    }
  });

  it('converts an edited temperature, and leaves out a Smoker Target the Cook does not have', () => {
    const [flat] = toCutDrafts(STORED, 'celsius');
    const edited: CutDraft = {
      ...flat,
      milestones: [
        { ...flat.milestones[0], temperature: '75', smokerTarget: '140' },
        { key: 'm-new', temperature: '90', action: 'rest', smokerTarget: '' },
      ],
    };
    const body = toUpdateTargetsRequest([edited], { cuts: STORED }, 'celsius');
    expect(body).not.toHaveProperty('smokerTarget');
    expect(body.cuts[0].milestones).toEqual([
      { id: 'm-wrap', temperature: 167, action: 'wrap', smokerTarget: 284 },
      { id: 'm-new', temperature: 194, action: 'rest' },
    ]);
    expect(toUpdateTargetsRequest([], { smokerTarget: 225 }, 'fahrenheit')).toEqual({
      smokerTarget: 225,
      cuts: [],
    });
  });

  it('checks only the Cut rules', () => {
    expect(validateCuts(toCutDrafts(STORED, 'fahrenheit'), 'fahrenheit')).toEqual({});
    const [flat] = toCutDrafts(STORED, 'fahrenheit');
    expect(validateCuts([{ ...flat, name: ' ' }], 'fahrenheit')).toEqual({
      'cuts.cut-flat.name': expect.stringMatching(/Name/),
    });
  });
});

describe("cutProblemKey: where the API's 400 about a Cut goes", () => {
  const cuts = toStartCookRequest(ID, 'd', {
    name: 'a',
    smokerTarget: '',
    cuts: [
      { ...BRISKET, key: 'c1', milestones: [] },
      {
        ...BRISKET,
        key: 'c2',
        foodPort: '3',
        milestones: [{ key: 'm1', temperature: '160', action: 'Wrap', smokerTarget: '' }],
      },
    ],
  }).cuts!;

  it.each([
    ['cuts: Each Cut needs a name', 'cuts.c1.name'],
    ['cuts: a Cut name must be at most 100 characters', 'cuts.c1.name'],
    ['cuts: Each Cut needs a kind of meat', 'cuts.c1.meatType'],
    ['cuts: a kind of meat must be at most 100 characters', 'cuts.c1.meatType'],
    ['cuts: A Cut weight must be a positive number', 'cuts.c1.weight'],
    ['cuts: a Cut weight must be at most 1000', 'cuts.c1.weight'],
    ['cuts: A Cut Food Port must be 1, 2, 3 or 4', 'cuts.c1.foodPort'],
    ['cuts: Each Milestone needs a temperature', 'cuts.c2.milestones.m1.temperature'],
    ['cuts: Each Milestone needs an action', 'cuts.c2.milestones.m1.action'],
    [
      'cuts: A Milestone Smoker Target must be above 0 and at most 1000 °F',
      'cuts.c2.milestones.m1.smokerTarget',
    ],
    ['cuts: Each Cut needs a unique id', 'cuts.c1'],
  ])('%s → %s', (message, key) => {
    expect(cutProblemKey(message, cuts)).toBe(key);
  });

  it('finds the Cut or Milestone that breaks the rule', () => {
    const named = [cuts[0], { ...cuts[1], name: ' ' }];
    expect(cutProblemKey('cuts: Each Cut needs a name', named)).toBe('cuts.c2.name');
    const sharing = [cuts[0], { ...cuts[1], foodPort: 2 as const }];
    expect(cutProblemKey('cuts: Food Port 2 has more than one Cut', sharing)).toBe(
      'cuts.c2.foodPort'
    );
    const heavy = [cuts[0], { ...cuts[1], weight: 1001 }];
    expect(cutProblemKey('cuts: a Cut weight must be at most 1000', heavy)).toBe('cuts.c2.weight');
    const hot = [
      cuts[0],
      {
        ...cuts[1],
        milestones: [
          cuts[1].milestones[0],
          { id: 'm2', temperature: 1, action: 'a', smokerTarget: 0 },
        ],
      },
    ];
    expect(cutProblemKey('cuts: A Milestone Smoker Target must be above 0', hot)).toBe(
      'cuts.c2.milestones.m2.smokerTarget'
    );
  });

  // The first Cut or Milestone sits on the rule's edge (which the API keeps), the
  // second breaks it, so each rule's bound and trimming pick the second.
  const edge = (first: Partial<CutInput>, second: Partial<CutInput>): CutInput[] => [
    { ...cuts[0], ...first },
    { ...cuts[1], ...second },
  ];
  const milestones = (a: Partial<MilestoneInput>, b: Partial<MilestoneInput>) => ({
    milestones: [
      { ...cuts[1].milestones[0], ...a },
      { ...cuts[1].milestones[0], id: 'm2', ...b },
    ],
  });
  it.each([
    [
      'cuts: a Cut name must be at most 100 characters',
      edge({ name: ` ${'a'.repeat(100)} ` }, { name: 'a'.repeat(101) }),
      'cuts.c2.name',
    ],
    ['cuts: Each Cut needs a kind of meat', edge({}, { meatType: ' ' }), 'cuts.c2.meatType'],
    [
      'cuts: a kind of meat must be at most 100 characters',
      edge({ meatType: 'a'.repeat(100) }, { meatType: 'a'.repeat(101) }),
      'cuts.c2.meatType',
    ],
    [
      'cuts: A Cut weight must be a positive number',
      edge({ weight: 0.5 }, { weight: 0 }),
      'cuts.c2.weight',
    ],
    [
      'cuts: a Cut weight must be at most 1000',
      edge({ weight: 1000 }, { weight: 1001 }),
      'cuts.c2.weight',
    ],
    [
      'cuts: Each Milestone needs a temperature',
      edge({}, milestones({ temperature: -10 }, { temperature: NaN })),
      'cuts.c2.milestones.m2.temperature',
    ],
    [
      'cuts: A Milestone Smoker Target must be above 0 and at most 1000 °F',
      edge({}, milestones({ smokerTarget: 1000 }, { smokerTarget: 1000.5 })),
      'cuts.c2.milestones.m2.smokerTarget',
    ],
  ])('puts "%s" on the one past the edge', (message, sent, key) => {
    expect(cutProblemKey(message, sent)).toBe(key);
  });

  it('is undefined for another message, or a body with no Cuts', () => {
    expect(cutProblemKey('name must be 1-100 non-blank characters', cuts)).toBeUndefined();
    expect(cutProblemKey('cuts: Each Cut needs a name', [])).toBeUndefined();
  });

  it('puts a Milestone rule on the Cut when no Cut has a Milestone', () => {
    expect(cutProblemKey('cuts: Each Milestone needs an action', [cuts[0]])).toBe('cuts.c1');
  });
});

describe('formatElapsed', () => {
  it('prints H:MM:SS and never goes negative', () => {
    expect(formatElapsed(0)).toBe('0:00:00');
    expect(formatElapsed(3_723_999)).toBe('1:02:03');
    expect(formatElapsed(30 * 3600 * 1000)).toBe('30:00:00');
    expect(formatElapsed(-5000)).toBe('0:00:00');
  });
});

describe('the start body is typed from the spec', () => {
  it("is the spec's StartCookRequest: missing, unknown and mistyped fields fail tsc", async () => {
    const { fetchMock } = installFetch(() => jsonResponse(201, {}));
    const client = createApiClient({ baseUrl: 'https://x.test/api', getToken: async () => 't' });
    const body = toStartCookRequest(ID, 'meatgeek3', {
      ...EMPTY_START_COOK,
      name: 'a',
    });

    // These lines exist for `tsc` (nx run web:typecheck, and ts-jest here):
    // if the generated types ever accepted them, the @ts-expect-error
    // directives would themselves become errors.
    const fromSpec: components['schemas']['StartCookRequest'] = body;
    const alias: StartCookRequest = fromSpec;
    // @ts-expect-error StartCookRequest requires name
    await client.POST('/cooks', { body: { id: ID, deviceId: 'meatgeek3' } });
    // @ts-expect-error smokerTarget is a number, not the form's string
    await client.POST('/cooks', { body: { ...alias, smokerTarget: '225' } });
    // @ts-expect-error StartCookRequest has no `probeTarget` field
    const unknownField: StartCookRequest = { ...alias, probeTarget: 200 };
    // @ts-expect-error StartCookRequest no longer has per-probe `targetTemps`
    const unknownProbe: StartCookRequest = { ...alias, targetTemps: { probe1: 200 } };

    await client.POST('/cooks', { body });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect([unknownField, unknownProbe]).toHaveLength(2);
  });
});

describe('Edit targets on the Cook page (#1069)', () => {
  const CUT: Cut = {
    id: 'cut-flat',
    name: 'Flat',
    meatType: 'beef',
    foodPort: 1,
    milestones: [{ id: 'm-pull', temperature: 203.04, action: 'pull', state: 'pending' }],
  };
  const OPENED: TargetsInput = toTargetsInput(
    { smokerTarget: 225, smokerRange: 25, cuts: [CUT] },
    'fahrenheit'
  );

  it("fills the form from the Cook, in the device's unit", () => {
    expect(OPENED).toEqual({
      smokerTarget: '225',
      smokerRange: '25',
      cuts: toCutDrafts([CUT], 'fahrenheit'),
    });
    // A range is a difference: scaled by 5/9, with no offset.
    expect(toTargetsInput({ smokerTarget: 225, smokerRange: 18 }, 'celsius')).toEqual({
      smokerTarget: '107.2',
      smokerRange: '10',
      cuts: [],
    });
    expect(toTargetsInput({}, 'fahrenheit')).toEqual({
      smokerTarget: '',
      smokerRange: '',
      cuts: [],
    });
  });

  describe('validateTargets', () => {
    const check = (changes: Partial<TargetsInput>, unit: 'fahrenheit' | 'celsius' = 'fahrenheit') =>
      validateTargets({ ...OPENED, ...changes }, OPENED, unit);
    const TARGET = 'Smoker target must be a number above 0 and at most 1000 °F.';
    const RANGE = 'Smoker range must be a number above 0 and at most 200 °F.';

    it('accepts the form as it opened, a blank Smoker Target, and the bounds', () => {
      expect(check({})).toEqual({});
      expect(check({ smokerTarget: ' ' })).toEqual({});
      expect(check({ smokerTarget: '1000', smokerRange: '200' })).toEqual({});
      expect(check({ smokerTarget: '0.1', smokerRange: '0.1' })).toEqual({});
    });

    it.each(['0', '-5', '1000.1', 'hot'])('refuses the Smoker Target %p', smokerTarget => {
      expect(check({ smokerTarget })).toEqual({ smokerTarget: TARGET });
    });

    it.each(['0', '-1', '200.1', 'wide'])('refuses the Smoker Range %p', smokerRange => {
      expect(check({ smokerRange })).toEqual({ smokerRange: RANGE });
    });

    it('refuses a blank range only when it had one', () => {
      expect(check({ smokerRange: '' })).toEqual({ smokerRange: 'Smoker range is required.' });
      const none = { ...OPENED, smokerRange: '' };
      expect(validateTargets(none, none, 'fahrenheit')).toEqual({});
    });

    it("checks a celsius device's values in °C", () => {
      expect(check({ smokerTarget: '537.7', smokerRange: '111.1' }, 'celsius')).toEqual({});
      expect(check({ smokerTarget: '-17.8', smokerRange: '111.2' }, 'celsius')).toEqual({
        smokerTarget: 'Smoker target must be a number above -17.8 and at most 537.8 °C.',
        smokerRange: 'Smoker range must be a number above 0 and at most 111.1 °C.',
      });
    });

    it('checks the Cuts as the start form does', () => {
      const cuts = [{ ...OPENED.cuts[0], name: '' }];
      expect(check({ cuts })).toEqual(validateCuts(cuts, 'fahrenheit'));
      expect(Object.keys(check({ cuts }))).toHaveLength(1);
    });
  });

  it('targetsChange: which writes the form needs', () => {
    expect(targetsChange(OPENED, OPENED)).toEqual({ targets: false, range: false });
    expect(targetsChange({ ...OPENED, smokerTarget: ' 225 ' }, OPENED)).toEqual({
      targets: false,
      range: false,
    });
    expect(targetsChange({ ...OPENED, smokerRange: ' 25 ' }, OPENED)).toEqual({
      targets: false,
      range: false,
    });
    expect(targetsChange({ ...OPENED, smokerTarget: '250' }, OPENED)).toEqual({
      targets: true,
      range: false,
    });
    expect(targetsChange({ ...OPENED, smokerRange: '10' }, OPENED)).toEqual({
      targets: false,
      range: true,
    });
    const cuts = [{ ...OPENED.cuts[0], foodPort: '2' }];
    expect(targetsChange({ ...OPENED, cuts }, OPENED)).toEqual({ targets: true, range: false });
  });

  describe('toEditTargetsRequest', () => {
    const LATEST = { smokerTarget: 275, cuts: [CUT] };

    it('keeps the latest Smoker Target when it was left as it opened', () => {
      expect(
        toEditTargetsRequest({ ...OPENED, smokerTarget: '225 ' }, OPENED, LATEST, 'fahrenheit')
      ).toEqual({
        smokerTarget: 275,
        cuts: [
          {
            id: 'cut-flat',
            name: 'Flat',
            meatType: 'beef',
            foodPort: 1,
            milestones: [{ id: 'm-pull', temperature: 203.04, action: 'pull' }],
          },
        ],
      });
      expect(
        toEditTargetsRequest(OPENED, OPENED, { cuts: [CUT] }, 'fahrenheit')
      ).not.toHaveProperty('smokerTarget');
    });

    it('sends a typed Smoker Target in °F, and leaves a blank one out', () => {
      expect(
        toEditTargetsRequest({ ...OPENED, smokerTarget: '250' }, OPENED, LATEST, 'fahrenheit')
          .smokerTarget
      ).toBe(250);
      expect(
        toEditTargetsRequest({ ...OPENED, smokerTarget: '121' }, OPENED, LATEST, 'celsius')
          .smokerTarget
      ).toBe(249.8);
      expect(
        toEditTargetsRequest({ ...OPENED, smokerTarget: '' }, OPENED, LATEST, 'fahrenheit')
      ).not.toHaveProperty('smokerTarget');
    });
  });

  it("toSmokerRange: the typed range in ± °F, a celsius device's scaled by 9/5", () => {
    expect(toSmokerRange({ ...OPENED, smokerRange: ' 15 ' }, 'fahrenheit')).toBe(15);
    expect(toSmokerRange({ ...OPENED, smokerRange: '10' }, 'celsius')).toBe(18);
    expect(toSmokerRange({ ...OPENED, smokerRange: '5.55' }, 'celsius')).toBe(10);
    expect(toSmokerRange({ ...OPENED, smokerRange: '' }, 'fahrenheit')).toBeNaN();
  });
});
