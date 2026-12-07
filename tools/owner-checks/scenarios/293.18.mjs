// 293.18 (#297, #758): the web live panel says Live while Readings arrive, then
// Online or Offline with the Reading's age once they stop. The Device stops
// being Live 3 polling intervals after its last Reading (90 s at the default
// 30 s); the wait covers an interval of up to 60 s.
export default {
  id: '293.18',
  title:
    "The web live panel shows Live while Readings arrive, then Online or Offline with the Reading's age once they stop",
  cook: { name: 'Live panel web' },
  steps: [
    {
      say: 'In a desktop browser, open https://meatgeekv2-web.vercel.app signed in as the owner, then Cooks → "Live panel web". Keep that page open where you can see the "Live readings" panel, and watch its badge while the readings below arrive.',
    },
    { sim: { count: 9, interval: '10s' }, why: 'Readings for 90 s: the Device is Live' },
    {
      ask: 'While those readings arrived, did the badge next to "Live readings" say "Live · last Reading <n> s ago"?',
      look: 'The badge next to "Live readings" says "Live · last Reading 4 s ago" (any number of seconds). Answer n if it said "Status unknown", "Waiting", "No reading for …" or anything else while the readings arrived.',
    },
    { waitSeconds: 200, why: 'no Readings: the Device stops being Live' },
    {
      ask: 'Does the badge now say "Online · last Reading 3 min <n> s ago" or "Offline · last Reading 3 min <n> s ago", with the seconds counting up?',
      look: 'The badge says "Online · last Reading 3 min 25 s ago" or "Offline · last Reading 3 min 25 s ago" (any seconds; it may be 4 min), and the seconds count up each second. Answer n if it says "Live", "Status unknown", "Waiting" or "No reading for …".',
    },
  ],
};
