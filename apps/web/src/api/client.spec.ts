import { createApiClient } from './client';
import { installFetch, jsonResponse } from '../test/fakes';

describe('createApiClient', () => {
  it('is typed by the OpenAPI spec: paths and methods it does not declare fail tsc', async () => {
    const { fetchMock } = installFetch(() => jsonResponse(404, {}));
    const client = createApiClient({ baseUrl: 'https://x.test/api', getToken: async () => 't' });

    // These lines exist for `tsc` (nx run web:typecheck, and ts-jest here):
    // if the generated types ever accepted them, the @ts-expect-error
    // directives would themselves become errors.
    // @ts-expect-error '/not-in-the-spec' is not a path in libs/api-specs/spec/openapi.yaml
    await client.GET('/not-in-the-spec');
    // @ts-expect-error /devices has no DELETE operation in the spec
    await client.DELETE('/devices');
    // @ts-expect-error ClaimDeviceRequest requires claimCode
    await client.POST('/devices/claim', { body: { deviceId: 'a', name: 'b' } });

    // A path the spec does declare type-checks.
    await client.GET('/devices');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
