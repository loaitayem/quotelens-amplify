#!/usr/bin/env node
/**
 * Zero-dependency static build script for AWS Amplify Hosting (amplify.yml).
 * Copies public/ -> dist/ and src/ -> dist/src/ (plus optional amplify_outputs.json).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(rootDir, 'public');
const srcDir = path.join(rootDir, 'src');
const distDir = path.join(rootDir, 'dist');
const outputsFile = path.join(rootDir, 'amplify_outputs.json');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'src'), { recursive: true });
fs.cpSync(publicDir, distDir, { recursive: true });
fs.cpSync(srcDir, path.join(distDir, 'src'), { recursive: true });

if (fs.existsSync(outputsFile)) {
  fs.cpSync(outputsFile, path.join(distDir, 'amplify_outputs.json'));
}

console.log(`QuoteLens static artifact built at ${distDir}`);
