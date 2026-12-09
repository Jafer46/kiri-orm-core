/**
 * Whether this test run builds every query with Knex (`npm run test:knex`, see test/setup.js).
 * Tests about the direct SQL path itself - its SQL text, its prepared statements, its own errors -
 * skip in that run; every other test must pass on both paths.
 */
export const KNEX_ONLY = process.env.KIRI_FAST_PATH === "off" || process.env.npm_lifecycle_event === "test:knex";
