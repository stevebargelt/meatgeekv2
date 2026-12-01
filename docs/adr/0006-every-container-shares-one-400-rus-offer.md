# Every Cosmos container shares one 400 RU/s database offer

All containers live in one database, `meatgeek_shared`, which holds a single 400 RU/s throughput offer at the database level. No container declares throughput of its own. The account is capped at 1000 RU/s (`total_throughput_limit`), the free-tier grant.

Dedicated offers cost at least 400 RU/s per container, so five containers would cost five times what MeatGeek needs. A database-level offer serves up to 25 containers for the same 400 RU/s. Azure cannot convert a dedicated container to shared throughput, and a database created without a shared offer cannot gain one later, so the choice is fixed when a database is created: changing it means a new database and moving the data.

## Consequences

- Every request draws on the same pool as Reading ingestion. Queries stay inside one partition, lists page by continuation token rather than offset ([0019](0019-lists-page-by-continuation-token.md)), and the API logs each request's RU charge.
- `scripts/assert-live-shared-throughput.sh` checks after each apply that the database holds the offer and no container holds one.

History: MG-53, MG-54, MG-62.
