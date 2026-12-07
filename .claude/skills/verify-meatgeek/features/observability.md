# Web telemetry (#433)

The web app sends browser RUM to the Application Insights resource `meatgeek-v2-dev-web-rum`. RUM covers
sessions, page views, a dependency for every fetch, and the app's own metrics such as `reading_to_screen_ms`.
Every API call carries a W3C `traceparent`, and the API continues that trace in `meatgeek-v2-dev-appinsights`.
A failed call shows its trace id to the User.

## Sub-features

- `traceparent`: a call to the API sends `traceparent: 00-<32 hex>-<16 hex>-01` and no `X-Request-ID`.
  The API answers with `x-request-id` set to the same 32 hex.
- `rum-send`: RUM POSTs to `https://<region>.in.applicationinsights.azure.com/v2/track` and gets `200`. No
  `Content Security Policy` error in the console.
- `one-trace`: the browser's dependency (web-rum) and the API's request (appinsights) share one `OperationId`
  in Log Analytics `meatgeek-v2-dev-logs`.
- `page-views`: one session; each navigation records one page view with the URL it arrived at (#787, fixed by
  #798). A click on a link to the page already open records none.
- `failed-call-trace-id`: a failed call's message ends `Trace ID: <32 hex>` (`apps/web/src/api/problem-message.tsx`),
  and that id finds the request in appinsights.
- `reading-to-screen`: an open Cook page reports `reading_to_screen_ms` for each pushed Reading.

## Driving it with web.mjs

Preconditions: the Verification Device is claimed by this User with no Active Cook, and `az` is signed in on
the dev subscription.

**Proven by** `journeys/rum-trace.mjs`: PASS on dev on 2026-12-05 (owner checks 433.18–20, 433.31, 433.32), and on
2026-12-07 against https://meatgeekv2-web.vercel.app serving b109082e (`dist/.verify/20261207T032311Z-99124`). It
reloads Devices to catch `GET /devices`, then visits Devices → Cooks, makes a failed Claim of `no-such-device`,
and opens a Cook on the Verification Device for 6 Readings. It writes `evidence/rum-trace/rum-trace.json` with
`devicesTraceId`, `claimTraceId`, `cookId`, the RUM POSTs and any CSP errors.

About 2 minutes after the run, read the rows (`--offset` takes hours, e.g. `1h` or `48h`; `2d` is refused):

```bash
J=dist/.verify/<run>/evidence/rum-trace/rum-trace.json
WS=$(az monitor log-analytics workspace show -g meatgeek-v2-dev-rg -n meatgeek-v2-dev-logs --query customerId -o tsv)
az monitor log-analytics query -w "$WS" --analytics-query "union AppDependencies, AppRequests | where OperationId == '$(jq -r .devicesTraceId $J)' | project TimeGenerated, Type, _ResourceId, Name, ResultCode" -o table
az monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-appinsights --offset 1h --analytics-query "requests | where operation_Id == '$(jq -r .claimTraceId $J)' | project timestamp, name, resultCode"
az monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-web-rum --offset 1h --analytics-query "pageViews | summarize n=count(), urls=make_list(url) by session_Id"
az monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-web-rum --offset 1h --analytics-query "customMetrics | where timestamp between (datetime(<startedAt>) .. datetime(<endedAt>)) | where name == 'reading_to_screen_ms' | summarize n=count(), avg(value), max(value)"
```

Expected:

- one-trace: an `AppDependencies` row on `meatgeek-v2-dev-web-rum` for the devices call, plus `AppRequests getDevices` on
  `meatgeek-v2-dev-appinsights`.
- failed-call-trace-id: one row, `claimDevice 403`.
- page-views: one row per navigation, read with
  `pageViews | where timestamp between (datetime(<startedAt>) - 1m .. datetime(<endedAt>)) | order by timestamp asc | project timestamp, url`.
  The run on 2026-12-07 had 7: web.mjs's load and reload of `/`, the journey's reload of `/`, then `/cooks`,
  `/devices/claim`, `/` and `/cooks/<cookId>`.
- reading-to-screen: count 6, average a few hundred ms. The run on 2026-12-05 had average 294, max 360; on
  2026-12-07, average 264, max 332.

## Gotchas

- The browser's dependency is named with the full URL (`GET https://<func host>/api/devices`), not the path.
- One page's API calls share the page view's operation id. One `OperationId` also holds the page's other calls
  (`getCooks`, the token call).
- Before #798 (b109082e) page views were inflated (#787): the sign-in return recorded each page view 3 times, and an
  in-app click to Cooks was recorded with url `/`. Count page views only on a deployment that has #798.
- `az monitor app-insights query` answers `BadArgumentError: The request had some invalid properties` for some queries,
  including `summarize views=count() by session_Id` and `union pageViews, dependencies, …`. Rename the column or
  query one table at a time.
- The health workbook's PromQL (owner check 433.45) can be run without the portal:
  - read it with `az rest --method get --url "https://management.azure.com<workbook id>?api-version=2023-06-01&canFetchContent=true"`;
  - POST each `queryText` to `<prometheusQueryEndpoint>/api/v1/query_range` with `az rest --resource https://prometheus.monitor.azure.com`.
