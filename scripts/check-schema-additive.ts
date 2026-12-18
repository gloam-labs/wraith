#!/usr/bin/env ts-node
/**
 * Schema Additive Guard CLI
 *
 * Invoked by CI (.github/workflows/ci.yml) and npm run db:verify:additive.
 */
import { main } from "../src/schemaAdditiveGuard";

main(process.env.GITHUB_STEP_SUMMARY);
