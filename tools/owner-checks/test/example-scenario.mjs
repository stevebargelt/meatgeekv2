// The runner's worked example: once owner check 293.7 (Smoker Ready sends
// exactly one notification, none after a short dip). The live acceptance
// suite proves that rule now (apps/api/acceptance/proofs/notification-rules.proof.ts,
// #883), so this is a test fixture, not a scenario: its id is on no Owner
// checks issue. simdevice's synthetic smoker reads 221–229 °F, inside 225 ± 25,
// so the second reading makes it Ready.
export default {
  id: '0.1',
  title:
    'Smoker Ready sends exactly one Time Sensitive notification, and none again after a short dip',
  cook: { name: 'Ready test', smokerTarget: 225 },
  steps: [
    { say: 'Lock your iPhone and keep its lock screen where you can see it.' },
    { sim: { count: 3, interval: '10s' }, why: 'the smoker reads 221–229 °F' },
    {
      ask: 'Look at your lock screen. Do you see one notification "Ready test: Smoker ready at <temp> °F" (no body), marked Time Sensitive?',
      look: 'Within about 30 s of the readings above, MeatGeek shows ONE notification titled "Ready test: Smoker ready at <temp> °F", where <temp> is a number like 226. It has no body text and is marked Time Sensitive. Answer n if none arrived, if two arrived, or if it says something else.',
    },
    {
      sim: { count: 2, interval: '10s', smoker: 150 },
      why: 'the lid lifted: the smoker dips to 150 °F',
    },
    { sim: { count: 3, interval: '10s' }, why: 'back in range' },
    { waitSeconds: 120, why: 'any second Smoker Ready would arrive by now' },
    {
      ask: 'Is that first notification still the only one from MeatGeek: nothing new since the lid dip?',
      look: 'Since "Ready test: Smoker ready at …", no other MeatGeek notification arrived: no second Smoker ready, and no Smoker out of Range. Answer n if anything new from MeatGeek arrived.',
    },
  ],
};
