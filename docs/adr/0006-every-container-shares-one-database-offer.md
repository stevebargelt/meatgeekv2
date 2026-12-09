# Every Cosmos container shares one manual database offer, sized per environment

All containers live in one database, `meatgeek_shared`, which holds a single manual throughput offer at the database level. No container declares throughput of its own, and the offer is never autoscale. The account is capped at 1000 RU/s (`total_throughput_limit`), the free-tier grant.

Dedicated offers cost at least 400 RU/s per container, so five containers would cost five times what MeatGeek needs. A database-level offer serves up to 25 containers for the price of one. Azure cannot convert a dedicated container to shared throughput, and a database created without a shared offer cannot gain one later, so the choice is fixed when a database is created: changing it means a new database and moving the data.

The offer's size is not part of that choice: it changes in place, so each environment sets it (`cosmos_shared_throughput` in its tfvars). Dev uses 1000 RU/s, the whole free-tier grant, at no cost. Prod keeps 400 RU/s until prod activation (#221) sizes it, because prod is not free-tier.

## Considered Options

- **400 RU/s everywhere** (the original decision). Dev's average load was about 3 RU/s, but the API's one-second bursts reached ~660 RU (`devices` point reads and `temperatures` history queries), and 40 minutes in 8 days were throttled. The SDK retried every 429, so no User saw an error (#844).
- **Autoscale.** Bills at 1.5 times the manual rate for the same ceiling; rejected.

## Consequences

- Every request draws on the same pool as Reading ingestion. Queries stay inside one partition, lists page by continuation token rather than offset ([0019](0019-lists-page-by-continuation-token.md)), and the API logs each request's RU charge.
- The cosmos-db module refuses an offer under 400 RU/s, off a multiple of 100, or over the account cap.
- `scripts/assert-live-shared-throughput.sh` checks after each apply that the database holds a manual offer of the RU/s Terraform declares (the `destination_database_throughput` output) and no container holds one.

History: MG-53, MG-54, MG-62. Amended 2026-12-09 (#844): the offer became per environment; dev's went from 400 to 1000 RU/s.
