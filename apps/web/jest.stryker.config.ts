/* eslint-disable */
// Mutation runs only (`nx run web:mutate`, stryker.config.json): `nx test web`'s
// config with its test environment wrapped for Stryker. The path is absolute
// because Stryker requires the configured environment itself, without
// expanding `<rootDir>`.
import { join } from 'node:path';
import config from './jest.config';

export default {
  ...config,
  testEnvironment: join(__dirname, 'jest.stryker.environment.cjs'),
};
