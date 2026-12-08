// 823.5 (#823, #831): a Cook started elsewhere puts its Lock-screen Activity
// on the iPhone by push-to-start, readings update it, and Stop ends it at once.
// Stop now sends the end alongside the Device's twin update (#831), so "Cook
// ended" must still arrive right after Stop.
export default {
  id: '823.5',
  title:
    "A Cook's Lock-screen Activity appears on the iPhone, updates with Readings, and shows Cook ended right after Stop",
  cook: { name: 'Activity test', smokerTarget: 225 },
  steps: [
    {
      ask: 'Lock your iPhone. Does the lock screen show a MeatGeek activity for "Activity test"?',
      look: 'Within about 30 s of the cook starting, the lock screen shows a MeatGeek Live Activity named "Activity test" (no readings yet is fine). If there is none, check Settings → MeatGeek → Live Activities is on. Answer n if it does not appear within a minute.',
    },
    { sim: { count: 3, interval: '10s' }, why: 'the smoker reads 221–229 °F' },
    {
      ask: 'Does the activity now show a smoker temperature between 221 and 229 °F?',
      look: 'Within about 30 s of the readings above, the "Activity test" activity on the lock screen shows a smoker reading between 221 and 229 °F. Answer n if it still shows no readings.',
    },
    { stop: true, why: 'the activity ends' },
    {
      ask: 'Within about 10 s of "Stopped cook", does the activity read "Cook ended"?',
      look: 'Within about 10 s of the "Stopped cook <id>." line above, the "Activity test" activity on the lock screen reads "Cook ended". Answer n if it takes longer, or still shows a running cook.',
    },
  ],
};
