# Lists and Reading history page by continuation token, with no offset and no total

`GET /cooks` and `GET /temperatures/history` return a page (`limit`, `hasMore`) and, when there is more, an opaque `continuationToken` the client sends back unchanged to get the next page. There is no `offset` and no `total`; `GET /temperatures/history` refuses an `offset` with a 400 that names it.

Every request draws on the one 400 RU/s offer that Reading ingestion also uses ([0006](0006-every-container-shares-one-400-rus-offer.md)). An offset page re-charges every skipped document on each page, and an exact total needs a separate COUNT query. A continuation token resumes where the last page stopped, inside one partition, so a page costs the same however deep it is. The measured charges are in `docs/architecture/data-flow.md`.

## Consequences

- Clients cannot jump to page N or show "N of M"; they page forward.
- A page can hold fewer than `limit` items while `hasMore` is true.
- The API clamps `limit` to its own maximum and reports the size it applied.

History: MG-85, HAR-75.
