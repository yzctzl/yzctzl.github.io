import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

/**
 * Astro integration that serves `standalone/` files directly during `astro dev`
 * without wrapping them in Astro layouts or CSS.
 * - `standalone/demo-page-01.html` -> `/demo-page-01` or `/demo-page-01/`
 * - `standalone/my-app/index.html` + assets -> `/my-app/` & `/my-app/*`
 */
export function standaloneDevIntegration() {
  return {
    name: 'standalone-dev-middleware',
    hooks: {
      'astro:server:setup': ({ server }) => {
        const standaloneDir = path.resolve(process.cwd(), 'standalone');

        server.middlewares.use((req, res, next) => {
          if (!req.url || !fs.existsSync(standaloneDir)) return next();

          const urlPath = decodeURIComponent(req.url.split('?')[0]);
          const clean = urlPath.replace(/^\/+/, '').replace(/\/+$/, '');
          if (!clean) return next();

          // Prevent path traversal
          const safeTarget = path.resolve(standaloneDir, clean);
          if (!safeTarget.startsWith(standaloneDir + path.sep) && safeTarget !== standaloneDir) {
            return next();
          }

          // Case 1: exact file match (e.g., /my-app/app.js or /demo-page-01.html)
          if (fs.existsSync(safeTarget) && fs.statSync(safeTarget).isFile()) {
            const ext = path.extname(safeTarget).toLowerCase();
            res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
            fs.createReadStream(safeTarget).pipe(res);
            return;
          }

          // Case 2: directory with index.html (e.g., standalone/my-app/index.html -> /my-app/)
          const dirIndex = path.join(safeTarget, 'index.html');
          if (fs.existsSync(dirIndex) && fs.statSync(dirIndex).isFile()) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            fs.createReadStream(dirIndex).pipe(res);
            return;
          }

          // Case 3: single HTML file mapped to clean URL (standalone/demo-page-01.html -> /demo-page-01/)
          const htmlFile = `${safeTarget}.html`;
          if (fs.existsSync(htmlFile) && fs.statSync(htmlFile).isFile()) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            fs.createReadStream(htmlFile).pipe(res);
            return;
          }

          next();
        });
      },
    },
  };
}
