// Keep test output readable; set GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL to debug when needed.
if (!process.env.GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL) {
  process.env.GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL = 'silent';
}

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['./test'],
  testTimeout: 60000,
};
