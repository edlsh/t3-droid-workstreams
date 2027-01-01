#!/usr/bin/env node
// The installed command. Plain JavaScript, because an older Node cannot even read src/cli.ts to say what is wrong.
import { readFileSync } from 'node:fs';
import * as module from 'node:module';

if (Number.parseInt(process.versions.node) < 24) {
  console.error(`t3-droid-workstreams needs Node 24 or newer, and this is Node ${process.versions.node} (${process.execPath}).`);
  process.exit(1);
}

const source = new URL('../src/', import.meta.url).href;
if (source.includes('/node_modules/')) {
  // Node does not run TypeScript inside node_modules, which is where a global install puts it.
  module.registerHooks({
    load(url, context, next) {
      if (!url.startsWith(source) || !url.endsWith('.ts')) return next(url, context);
      const { emitWarning } = process;
      process.emitWarning = () => {};
      try {
        return { format: 'module', source: module.stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')), shortCircuit: true };
      } finally {
        process.emitWarning = emitWarning;
      }
    },
  });
}
await import('../src/cli.ts');
