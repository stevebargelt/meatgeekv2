# Sentry for the API and the web app

MeatGeek uses Sentry for the iOS app only (the `meatgeek-ios` project, and, once #845 lands, its widget extension). The Azure Functions API and the web app have no Sentry project and no Sentry SDK. Their errors go to Application Insights.

## Why this is out of scope

**App Insights is already the error store for both.**

- The API exports requests, dependencies, traces and exceptions through OpenTelemetry (`@azure/monitor-opentelemetry`).
- The web app reports page views, its API calls and unhandled exceptions through browser RUM, to its own App Insights resource (`meatgeek-v2-dev-web-rum` in dev).
- API failures are already alerted on: `function-failure-rate` and `api-success` in `apps/infrastructure/modules/monitoring/`.
- Each of the two App Insights resources also has the Failure Anomalies detector Azure creates with it. Terraform doesn't manage these detectors, and they notify Azure's own `Application Insights Smart Detection` action group. For the web app's errors, its detector is the only failure alert.

A second error tool would hold a second copy of the same exceptions, with its own alerts to tune and its own retention.

**The two tools are already joined where it matters.** Sentry is on the phone because App Insights can't see a native crash. Each API call the app makes leaves a Sentry breadcrumb with its W3C trace id, and that id finds the request, its dependencies and any exception in App Insights. Server-side Sentry would add nothing a crash report can't already reach.

**Sentry's event quota is shared across the owner's whole Sentry organization.** Server and browser errors would draw on the same plan as every other app's crash reports, for errors App Insights keeps anyway.

## What would change this

A need App Insights can't meet. One example is issue grouping with "new issue" notifications that a scheduled-query alert on App Insights `exceptions` can't give. That would be an alerting change in App Insights first, decided on its own merits; see #847 for proving the existing alerts.

## Prior requests

- #845: "Sentry covers only iOS, and meatgeek-ios has recorded 0 events": its backend and web part (B). The issue now covers the widget extension only.
