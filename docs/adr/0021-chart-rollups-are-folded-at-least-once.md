# Chart rollups are folded at least once, and double counts are accepted

A Cook's chart reads per-Device, per-hour documents in the `temperature-rollups` container, each holding per-minute slots of `{n, min, max, sum}` per Probe Line ([0001](0001-readings-are-short-lived-charts-are-permanent.md)). Only the `rollupTemperatures` change-feed trigger writes them. It folds each batch from `temperatures` in memory, then does one read-merge-replace with `If-Match` per touched document. A bucket that fails is thrown, so the lease is not checkpointed and the change feed delivers the batch again.

The change feed delivers each Reading at least once. A batch that was written but not checkpointed, because the host crashed between the two, is folded a second time. That double-counts `n` and `sum` for those Readings, so their minute's average leans towards them; `min` and `max` are unaffected. This is accepted: it needs a crash in a narrow window, it skews one or a few minutes of one chart, and exactly-once would need a per-Reading ledger costing a write per Reading, which is the cost this read model exists to avoid.

## Consequences

- One write per touched hour document per batch, not per Reading. Writes are paced well inside the shared 400 RU/s offer ([0006](0006-every-container-shares-one-400-rus-offer.md)).
- A chart average can be slightly off after a host crash. Because Readings expire after 7 days, a chart cannot be rebuilt once they are gone ([0001](0001-readings-are-short-lived-charts-are-permanent.md)).

History: HAR-74, HAR-86.
