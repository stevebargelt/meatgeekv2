/* eslint-disable */
// Mutation runs only (`nx run web:mutate`, jest.stryker.config.ts): Stryker's
// per-test coverage needs the test environment wrapped with its mixin. `nx test
// web` keeps using jest.environment.cjs unwrapped.
const { mixinJestEnvironment } = require('@stryker-mutator/jest-runner');
const WebTestEnvironment = require('./jest.environment.cjs');

module.exports = mixinJestEnvironment(WebTestEnvironment);
