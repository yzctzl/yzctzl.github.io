#!/usr/bin/env bun
/**
 * Sync `standalone/` independent pages directly into `dist/` untouched:
 * - `standalone/demo-page-01.html` -> `dist/demo-page-01/index.html` (URL: /demo-page-01/)
 * - `standalone/my-app/index.html` (+ sibling JS/CSS/assets) -> `dist/my-app/` (URL: /my-app/)
 *
 * Runs AFTER Pagefind indexing so unlisted standalone pages stay private
 * (direct-link reachable without appearing in search or blog navigation).
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const STANDALONE_DIR = path.join(ROOT, 'standalone');
const DIST_DIR = path.join(ROOT, 'dist');

const RESERVED_SLUGS = new Set(['posts', 'archive', 'tags', 'labs', 'pagefind', 'typst', '_astro']);

function copyRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function main() {
  if (!fs.existsSync(STANDALONE_DIR)) {
    console.log('[standalone] No standalone/ directory found, skipping.');
    return;
  }
  if (!fs.existsSync(DIST_DIR)) {
    console.error('[standalone] dist/ does not exist. Run `astro build` first.');
    process.exit(1);
  }

  let count = 0;

  for (const entry of fs.readdirSync(STANDALONE_DIR, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'readme.md') continue;

    if (entry.isFile() && /\.html?$/i.test(entry.name)) {
      const slug = entry.name.replace(/\.html?$/i, '');
      if (RESERVED_SLUGS.has(slug)) {
        console.warn(`[standalone] Skipping reserved route name: ${entry.name}`);
        continue;
      }
      const targetDir = path.join(DIST_DIR, slug);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(path.join(STANDALONE_DIR, entry.name), path.join(targetDir, 'index.html'));
      console.log(`[standalone] ${entry.name} -> /${slug}/`);
      count++;
    } else if (entry.isDirectory()) {
      const slug = entry.name;
      if (RESERVED_SLUGS.has(slug)) {
        console.warn(`[standalone] Skipping reserved route directory: ${slug}/`);
        continue;
      }
      const targetDir = path.join(DIST_DIR, slug);
      copyRecursive(path.join(STANDALONE_DIR, slug), targetDir);
      console.log(`[standalone] ${slug}/ -> /${slug}/`);
      count++;
    }
  }

  console.log(`[standalone] Synced ${count} standalone page(s).`);
}

main();
