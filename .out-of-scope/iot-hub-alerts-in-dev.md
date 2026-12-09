# IoT Hub alerts in dev

Dev has no Azure Monitor alert on the IoT Hub itself: none on twin-read or connection failures, throttling, or the daily message quota. Hub trouble in dev is caught by the API's own alerts (`api-success`, `function-failure-rate`) and, during a **Cook**, by `device-silent-during-cook`. The hub's diagnostic logs and metrics still go to Log Analytics, for diagnosis after the fact.

## Why this is out of scope

**The API's alerts already catch hub trouble that matters, and caught it first.** In the one real hub incident (2026-12-06, IoT Hub `504000` timeouts, Azure support case 2612070010000636):

- `api-success` fired at 5:05 PM PST, 4 minutes after it began.
- The hub's own `c2d.twin.read.failure` metric stayed at 0 for the first hour (17:00–18:00 PST), then rose to 44 and 39 an hour.

So a hub metric alert would have fired about 70 minutes after the API's. It would have said _where_, but the API's logs (`iothub_get_twin_failed`, `connections ... failed=N`) already said that.

**Throttling and quota can't happen at dev's scale.** Dev runs 1–3 Devices. Over the 15 days to 2026-12-08:

- `throttledRequests` and `d2c.telemetry.ingress.sendThrottle` were 0;
- peak `dailyMessageQuotaUsed` was 31,859 of the S1 unit's 400,000 (8%).

**Connection-failure rules would mostly page on tests.** Most `deviceConnect` errors in dev come from test and verification Devices started and stopped on purpose: 19 of the 22 on 2026-12-06 were the Verification Device's own runs. A rule would need a growing list of exclusions to stay quiet.

For reference, normal days peak at 5 twin-read failures an hour, so a rule like "more than 10 in an hour" would be quiet and cost about $0.10 a month. This decision is about value, not price.

## What is not covered by this

Prod. With real Devices and real **Cooks**, hub alerts (connection failures, throttling, quota) are decided when prod is activated (#221).

## Prior requests

- #846: "Add Azure Monitor alerts for IoT Hub (twin/connection failures, throttling, quota)".
