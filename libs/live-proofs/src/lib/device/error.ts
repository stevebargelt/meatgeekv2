/** A Device driver step that failed: its message names the step, the Device
 *  and the last thing simdevice said (#948). */
export class DeviceDriverError extends Error {
  override name = 'DeviceDriverError';
}
