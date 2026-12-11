// 873.1 (#873): the iPhone's Cook screen catches up on return from the
// background. The Readings sent while the app is in the background dip the
// smoker to 150 °F, so a chart that caught up shows the dip; one that did not
// shows nothing between the readings before and after.
export default {
  id: '873.1',
  title: 'Back from the background, the iPhone Cook screen chart has no gap',
  cook: { name: 'Gap test', smokerTarget: 225 },
  steps: [
    { sim: { count: 3, interval: '10s' }, why: 'the smoker reads 221–229 °F' },
    {
      say: 'On your iPhone open MeatGeek → Cooks → "Gap test". Wait until the chart shows the smoker line near 225 °F, then press the Home gesture to send MeatGeek to the background. Leave it there.',
    },
    {
      sim: { count: 12, interval: '10s', smoker: 150 },
      why: 'two minutes with the smoker at 150 °F, while the app is in the background',
    },
    { say: 'Open MeatGeek again: it comes back on the "Gap test" Cook screen. Wait about 10 s.' },
    {
      ask: 'Does the chart now show the smoker line dropping to about 150 °F for the last two minutes, with no gap before it?',
      look: 'Without pulling to refresh or leaving the screen, the "Gap test" chart shows the smoker line near 225 °F, then a dip to about 150 °F covering about two minutes, continuous with the line before it. Answer n if the chart ends where it was before you left, or has a gap where the dip should be.',
    },
  ],
};
