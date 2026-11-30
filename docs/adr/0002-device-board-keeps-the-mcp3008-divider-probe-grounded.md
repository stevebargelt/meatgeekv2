# The Device board keeps the MCP3008 divider, with the Probe on the grounded side

The first printed board for a **Device** (a HAT for the Raspberry Pi 4) copies the hand-wired probe circuit: each **Port** is a voltage divider read by an MCP3008, with the 3.3V rail as both divider supply and ADC reference. Hardening is added (0.1% 1kΩ resistors, an RC filter and a TVS diode per **Port**), but the topology is the same, so the controller's driver and its per-**Port** **Calibration** carry over. One thing changes: the Pt1000 moves from the 3.3V side of the divider to the ground side. On the 3.5mm jacks, tip is the signal and ring and sleeve are ground. A mono plug shorts ring to sleeve, and a probe sheath touching the **Smoker** shorts to ground. With the hand-wired layout either one could short the 3.3V rail or put it on an ADC input.

## Considered Options

- **A MAX31865 per Port, or a 16-bit ADC such as the ADS1220 with its own reference.** Much finer resolution than the MCP3008's roughly 2.7 °F per step at 225 °F, and possibly no **Calibration** offsets. Rejected for v1: it needs a new driver and costs more, and the goal of v1 is a board that is easy to build, not a better measurement. It remains the candidate for v2.
- **Keep the Probe on the 3.3V side.** No controller change, but every jack sleeve would carry 3.3V.

## Consequences

- The resistance formula depends on which side the Probe is on. A hand-wired **Device** and a HAT **Device** need different formulas, so the controller has a `--divider` setting until every **Device** has a HAT.
- The board has no HAT ID EEPROM (it leaves an unpopulated footprint), so software cannot detect the board revision. The setting is configured, not detected.
