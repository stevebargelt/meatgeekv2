# Readings are short-lived; a Cook's chart is permanent

In every environment, every **Reading** expires 7 days after it is written, whether or not it belongs to a **Cook**. The **Cook**'s chart, built from those Readings as per-minute rollups, is kept forever. A Reading arrives every few seconds, and nothing reads it after the **Cook** ends except the chart, so keeping the raw Readings forever would cost storage without buying anything.

The first version of this decision expired a Reading taken while no **Cook** is **Active** after 24 hours, because such a Reading only shows that a **Device** is connected and working. That distinction was dropped (#286). IoT Hub's Cosmos endpoint stores the **Device**'s message nested under `Body`, and Cosmos reads a per-item expiry only from a top-level `ttl`, so the **Device** cannot set one. A per-Reading expiry would need a second writer: either a change-feed trigger that patches a `ttl` onto each Reading (one extra write per Reading, and the patch re-enters the change feed the rollup listens on), or ingestion through the API instead of the IoT Hub route. With one **Device**, the storage the 24 hours would save is negligible and does not pay for either.

## Consequences

- Once a **Cook**'s Readings expire, its chart can no longer be rebuilt or rebucketed from raw data. A change to how the chart is computed applies only to **Cooks** that ended in the last 7 days.
- The expiry is one default for the whole store, the `temperatures` container's `default_ttl` of 604800 seconds. No Reading carries its own `ttl`.
- Cosmos counts the 7 days from the write, so a Reading buffered on the **Device** while it was offline expires 7 days after it arrives, not after it was taken.
- Readings outside a **Cook** live as long as a **Cook**'s Readings. Telling them apart later means adding the second writer described above.
- This replaces the earlier retention of 7 days in dev and 90 in prod.
