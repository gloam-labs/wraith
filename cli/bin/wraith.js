#!/usr/bin/env node

/**
 * Wraith CLI Entrypoint.
 */

import { createProgram } from '../src/cli.js';

const program = createProgram();
program.parse(process.argv);
