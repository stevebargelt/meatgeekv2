/** #952: a Device driver step that failed. Its message names the step, the
 *  Device and the last thing simdevice said. */
export class DeviceDriverError extends Error {
  override name = 'DeviceDriverError';
}
