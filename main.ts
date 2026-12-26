// Northstar Quality Momentum — sandbox entrypoint for predicted-stocks-week-01.
//
// The make.fun sandbox runs this file offline (Node 22, stdlib only, no
// environment secrets). Its single job is to hand the judges our bind
// receipt: PREDICTED.json, which ties this repository to the predicted.gg
// agent "northstar-quality-momentum-epn6" that trades the live race.
//
// The actual trading bot (node/bot.mjs) runs on our own machine against
// api.predicted.gg during the Dec 28-30 NYSE sessions; nothing here places
// orders, reads credentials, or touches the network. Keeping this file
// boring is deliberate: the receipt it copies is the whole deliverable,
// and a byte-identical copy across the two sandbox runs is what the
// checker wants to see.

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

// The harness mounts the repository at /bot and collects results from
// /output, but both can be overridden for local testing.
const sourceDir = resolve(process.env.MAKEFUN_BOT_DIR ?? '/bot');
const outputDir = resolve(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const receiptName = 'PREDICTED.json';
const sourcePath = join(sourceDir, receiptName);
const outputPath = join(outputDir, receiptName);

function fail(reason: string): never {
  console.error(`[northstar] cannot deliver ${receiptName}: ${reason}`);
  process.exit(1);
}

if (!existsSync(sourcePath)) {
  fail(`no such file: ${sourcePath} (did the bind step run?)`);
}

try {
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(sourcePath, outputPath);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

const bytes = statSync(outputPath).size;
if (bytes === 0) {
  fail('copied receipt is empty');
}
console.log(`[northstar] ${receiptName} delivered (${bytes} bytes) -> ${outputPath}`);
