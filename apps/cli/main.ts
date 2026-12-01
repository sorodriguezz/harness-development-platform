#!/usr/bin/env node
// Entry point. Sources run directly on Node; the compile cache keeps start-up fast by reusing
// the stripped and compiled modules of previous runs.
import { enableCompileCache } from 'node:module';

enableCompileCache();
const { main } = await import('./cli.ts');
process.exitCode = await main(process.argv.slice(2));
