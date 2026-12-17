// 1009.3 (#1009, #1017, #1025): the Device's temperature unit reaches the Pi's
// displays. The API writes the unit to the twin (#1014), the data-pusher tells
// the controller (#1017), and the LCD and OLED draw it (#1010). Machines prove
// the path up to the twin; only eyes on the real panels see the last hop. The
// runner sets the owner's real Device to celsius, asks, and always puts the
// unit it had back.
export default {
  id: '1009.3',
  title: "The Pi's displays switch to °C when the Device's unit is set to Celsius in the cloud",
  device: 'pi',
  steps: [
    {
      say: "Stand where you can see the Pi's displays: the OLED, and the LCD if one is fitted. The Pi is on, online, and runs software from a main that has #1017 (apps/data-pusher/deploy/onboard-pi.sh pi@<its LAN IP> updates it).",
    },
    { unit: 'celsius', why: 'the pusher tells the controller within seconds' },
    {
      ask: 'Within about 30 s, do the displays show the temperatures in °C, with no default or last-known note?',
      look: 'Within about 30 s of the "Set … to celsius." line above, the OLED\'s top line reads `S <n> C` (or, with the Smoker probe unplugged, `S unplg` with a bare `C` on the line under it) with no `F default` or `C last known` line, and an LCD, if fitted, ends its Smoker row in `C` with no `last` or `dflt`. Answer n if either still shows F, or a default or last-known note stays.',
    },
  ],
};
