import { __setKnexOnlyForTests } from "../src/crud/fast-path.js";

// `npm run test:knex` (or KIRI_FAST_PATH=off) runs the whole suite with every query built by Knex.
// The direct SQL path and Knex must give the same results, so both runs must pass (since 0.3.0).
// The script name is checked so it works the same in every shell, Windows included.
__setKnexOnlyForTests(process.env.KIRI_FAST_PATH === "off" || process.env.npm_lifecycle_event === "test:knex");
