/* eslint-disable */
// Mutation runs only (`nx run web:mutate`, stryker.config.json): `nx test web`'s
// config with its test environment wrapped for Stryker. Not named jest.*.config.ts:
// it runs test-repeat's `web` suite, so it needs no suite of its own. The path is absolute
// because Stryker requires the configured environment itself, without
// expanding `<rootDir>`.
import { join } from 'node:path';
import config from './jest.config';

export default {
  ...config,
  testEnvironment: join(__dirname, 'stryker.jest.environment.cjs'),
};
