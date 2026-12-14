// Safe static UI file server for the Vite SPA bundle (`@the-librarian/web`).
// Enforces strict lexical + symlink-resolved containment and SPA `index.html` fallback.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

function hasIndexHtml(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, "index.html")).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the static web UI directory for `librarian-server`:
 * 1. Explicit `LIBRARIAN_STATIC_DIR` (`"none"` / `"off"` disables static UI serving).
 * 2. Monorepo sibling `../../web/dist-app` relative to `baseDir`.
 * 3. Installed `@the-librarian/web/dist-app` resolved via Node module resolution.
 */
export function resolveStaticDir(
  env: Readonly<Record<string, string | undefined>>,
  baseDir: string = import.meta.dirname,
): string | null {
  const explicit = env.LIBRARIAN_STATIC_DIR?.trim();
  if (explicit) {
    if (/^(none|off|false)$/i.test(explicit)) return null;
    return explicit;
  }

  const siblingDist = path.resolve(baseDir, "../../web/dist-app");
  if (hasIndexHtml(siblingDist)) return siblingDist;

  try {
    const req = createRequire(path.join(baseDir, "package.json"));
    const webPkg = req.resolve("@the-librarian/web/package.json", { paths: [baseDir] });
    const pkgDist = path.join(path.dirname(webPkg), "dist-app");
    if (hasIndexHtml(pkgDist)) return pkgDist;
  } catch {
    // `@the-librarian/web` not installed alongside server-node; run API-only.
  }
  return null;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function isInsideRoot(rootDir: string, candidate: string): boolean {
  const rel = path.relative(rootDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveRealFileInsideRoot(realRoot: string, candidate: string): string | null {
  if (!fs.existsSync(candidate)) return null;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isInsideRoot(realRoot, realTarget)) return null;
  try {
    return fs.statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

/**
 * Serve a static asset or SPA `index.html` fallback from `staticDir`.
 * Returns `null` if `staticDir` is unset or does not exist.
 */
export function serveStaticAsset(
  request: Request,
  staticDir: string | null | undefined,
): Response | null {
  if (!staticDir) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const rootDir = path.resolve(staticDir);
  if (!fs.existsSync(rootDir)) return null;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return null;
  }

  const url = new URL(request.url);
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (decodedPath.includes("\0")) {
    return new Response("Bad Request", { status: 400 });
  }

  // Strip leading slashes so path.resolve stays under rootDir.
  const relSegment = decodedPath.replace(/^\/+/, "");
  const requestedFile = relSegment
    ? path.resolve(rootDir, relSegment)
    : path.join(rootDir, "index.html");

  // Explicitly reject traversal attempts (even extensionless ones) before SPA fallback.
  if (relSegment && !isInsideRoot(rootDir, requestedFile)) {
    return new Response("Not Found", { status: 404 });
  }

  let targetFile = resolveRealFileInsideRoot(realRoot, requestedFile);
  if (!targetFile && !path.extname(relSegment)) {
    // SPA client-side route fallback to `index.html` (only for in-root extensionless paths).
    targetFile = resolveRealFileInsideRoot(realRoot, path.join(rootDir, "index.html"));
  }

  if (!targetFile) {
    return new Response("Not Found", { status: 404 });
  }

  const isHtml = path.extname(targetFile).toLowerCase() === ".html";
  const isHashedAsset = decodedPath.startsWith("/assets/");
  const headers = new Headers({
    "content-type": mimeForPath(targetFile),
    "x-content-type-options": "nosniff",
    "cache-control": isHtml
      ? "no-cache"
      : isHashedAsset
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600",
  });

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const body = fs.readFileSync(targetFile);
  return new Response(body, { status: 200, headers });
}
