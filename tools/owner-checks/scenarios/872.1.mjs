// 872.1 (#872): an open web Cook page catches up after its connection drops.
// The Readings sent while the laptop is offline dip the smoker to 150 °F, so a
// chart that caught up shows the dip; one that did not shows nothing between
// the readings before and after.
export default {
  id: '872.1',
  title: 'Back online, an open web Cook page chart has no gap',
  cook: { name: 'Web gap test', smokerTarget: 225 },
  steps: [
    { sim: { count: 3, interval: '10s' }, why: 'the smoker reads 221–229 °F' },
    {
      say: 'On your laptop open https://meatgeekv2-web.vercel.app, sign in, go to Cooks → "Web gap test". Wait until the chart shows the smoker line near 225 °F. Then turn the laptop\'s Wi-Fi off (or unplug its network) and leave the page open. Keep this terminal on a machine that stays online.',
    },
    {
      sim: { count: 12, interval: '10s', smoker: 150 },
      why: 'two minutes with the smoker at 150 °F, while the page is offline',
    },
    {
      say: 'Turn the laptop\'s Wi-Fi back on. Do not reload the page. Wait until its live panel no longer says "Reconnecting", then about 10 s more.',
    },
    {
      ask: 'Does the chart now show the smoker line dropping to about 150 °F for the last two minutes, with no gap before it?',
      look: 'Without reloading, the "Web gap test" chart shows the smoker line near 225 °F, then a dip to about 150 °F covering about two minutes, continuous with the line before it. Answer n if the chart ends where it was before you went offline, or has a gap where the dip should be.',
    },
  ],
};
