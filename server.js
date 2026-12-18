// Company page API: a local stand-in for the backend, so the recruiter dashboard (editor) and
// the website (published page) can be tried end to end before the real endpoints exist.
// API.md describes the endpoints and data the real backend should implement.
//
//   node server.js            (PORT=4010 by default)
//
// No dependencies: Node's own http server, companies stored as JSON files in ./data, uploaded
// images in ./uploads. Not for production: it trusts any caller (see AUTH below).

import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, createReadStream, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4010);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const DATA = process.env.DATA_DIR || join(ROOT, "data");
const UPLOADS = process.env.UPLOADS_DIR || join(ROOT, "uploads");
// AUTH=required: admin endpoints need an Authorization header (any value). The real backend
// checks the token is a recruiter admin of that company.
const AUTH_REQUIRED = process.env.AUTH === "required";
const MAX_SETTINGS_BYTES = 1024 * 1024; // 1 MB of settings JSON
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB per image
const REVISIONS_KEPT = 50;
const IMAGE_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

mkdirSync(DATA, { recursive: true });
mkdirSync(UPLOADS, { recursive: true });

/* ------------------------------------------------------------------ storage */

const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/i;
const fileOf = (slug) => join(DATA, `${slug.toLowerCase()}.json`);

function readPage(slug) {
  const file = fileOf(slug);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function writePage(page) {
  const file = fileOf(page.slug);
  writeFileSync(`${file}.tmp`, JSON.stringify(page, null, 2));
  renameSync(`${file}.tmp`, file); // atomic: a crash mid-write never leaves half a file
}

const emptyPage = (slug) => ({
  slug: slug.toLowerCase(),
  version: 0,
  draft: null,
  draft_updated_at: null,
  draft_updated_by: null,
  published: null,
  published_at: null,
  published_by: null,
  revisions: [],
});

/* ------------------------------------------------------------------ http helpers */

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(body === undefined ? "" : JSON.stringify(body));
}
const error = (res, status, code, detail, extra = {}) => send(res, status, { code, detail, ...extra });

function cors(req, res) {
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept");
  res.setHeader("Access-Control-Max-Age", "600");
}

function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return; // let the rest drain, so the client still gets the 413
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error("The request is too large (settings: 1 MB at most; images: 5 MB)."), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req, MAX_SETTINGS_BYTES + 4096);
  try {
    return raw.length ? JSON.parse(raw.toString("utf8")) : {};
  } catch {
    throw Object.assign(new Error("Body isn't valid JSON."), { status: 400, code: "invalid_json" });
  }
}

// The one file of a multipart/form-data body (field "image")
function parseMultipart(body, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!boundary) return null;
  const delimiter = Buffer.from(`--${boundary[1] || boundary[2]}`);
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const next = body.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    const part = body.subarray(start + delimiter.length + 2, next - 2); // skip CRLFs
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const head = part.subarray(0, headerEnd).toString("utf8");
      if (/name="image"/i.test(head)) {
        return {
          filename: /filename="([^"]*)"/i.exec(head)?.[1] || "image",
          type: (/content-type:\s*([^\r\n]+)/i.exec(head)?.[1] || "").trim().toLowerCase(),
          data: part.subarray(headerEnd + 4),
        };
      }
    }
    start = next;
  }
  return null;
}

// Who is calling, for draft_updated_by / published_by. Locally: the token's payload (not
// verified) if it is a JWT, else "local admin". The real backend uses the authenticated user.
function caller(req) {
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "")?.[1];
  if (!token) return "local admin";
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return payload.email || payload.username || payload.name || (payload.user_id ? `user ${payload.user_id}` : "local admin");
  } catch {
    return "local admin";
  }
}

function validateSettings(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return "settings must be a JSON object.";
  if (Buffer.byteLength(JSON.stringify(settings)) > MAX_SETTINGS_BYTES) return "settings are over 1 MB (upload images instead of embedding them).";
  if (settings.schemaVersion !== undefined && !Number.isInteger(settings.schemaVersion)) return "schemaVersion must be an integer.";
  return null;
}

const revisionMeta = ({ id, published_at, published_by }) => ({ id, published_at, published_by });

/* ------------------------------------------------------------------ routes */

async function handle(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return send(res, 204);

  const url = new URL(req.url, PUBLIC_URL);
  const parts = url.pathname.split("/").filter(Boolean);

  if (url.pathname === "/" || url.pathname === "/health") {
    const pages = readdirSync(DATA).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
    return send(res, 200, { ok: true, service: "company-page-api (local)", auth: AUTH_REQUIRED ? "required" : "open", companies: pages });
  }

  // Uploaded images
  if (parts[0] === "uploads" && parts.length === 3 && SLUG.test(parts[1]) && /^[\w-]+\.\w+$/.test(parts[2])) {
    const file = join(UPLOADS, parts[1].toLowerCase(), parts[2]);
    if (!existsSync(file)) return error(res, 404, "not_found", "No such image.");
    const type = Object.entries(IMAGE_TYPES).find(([, ext]) => ext === extname(file))?.[0] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Content-Length": statSync(file).size, "Cache-Control": "public, max-age=31536000, immutable" });
    return createReadStream(file).pipe(res);
  }

  // /api/company-page/<slug>/...
  if (parts[0] !== "api" || parts[1] !== "company-page" || !parts[2]) return error(res, 404, "not_found", "Unknown endpoint.");
  const slug = decodeURIComponent(parts[2]);
  if (!SLUG.test(slug)) return error(res, 400, "invalid_slug", "Invalid company slug.");
  const action = parts.slice(3).join("/");
  const route = `${req.method} ${action.replace(/^revisions\/[^/]+$/, "revisions/:id")}`;

  // Public: the published page
  if (route === "GET ") {
    const page = readPage(slug);
    if (!page?.published) return error(res, 404, "not_published", "This company has no published page.");
    return send(res, 200, { slug: page.slug, settings: page.published, published_at: page.published_at }, { "Cache-Control": "public, max-age=60" });
  }

  // Everything else is for the company's admins
  if (AUTH_REQUIRED && !req.headers.authorization) return error(res, 401, "not_authenticated", "Sign in as a recruiter admin.");
  const who = caller(req);
  const page = readPage(slug) || emptyPage(slug);
  const checkVersion = (version) => {
    if (version === undefined || version === null || Number(version) === page.version) return true;
    error(res, 409, "version_conflict", "The page was changed since you loaded it.", {
      version: page.version,
      draft_updated_at: page.draft_updated_at,
      draft_updated_by: page.draft_updated_by,
    });
    return false;
  };

  switch (route) {
    case "GET draft": {
      const { revisions, ...rest } = page;
      return send(res, 200, { ...rest, revisions: revisions.map(revisionMeta) });
    }

    case "PUT draft": {
      const body = await readJson(req);
      const invalid = validateSettings(body.settings);
      if (invalid) return error(res, 400, "invalid_settings", invalid);
      if (!checkVersion(body.version)) return;
      page.draft = body.settings;
      page.draft_updated_at = new Date().toISOString();
      page.draft_updated_by = who;
      page.version += 1;
      writePage(page);
      return send(res, 200, { version: page.version, draft_updated_at: page.draft_updated_at, draft_updated_by: page.draft_updated_by });
    }

    case "POST publish": {
      const body = await readJson(req);
      const settings = body.settings ?? page.draft;
      const invalid = validateSettings(settings);
      if (invalid) return error(res, 400, "invalid_settings", invalid);
      if (!checkVersion(body.version)) return;
      const now = new Date().toISOString();
      const revision = { id: randomUUID(), settings, published_at: now, published_by: who };
      Object.assign(page, {
        draft: settings,
        draft_updated_at: now,
        draft_updated_by: who,
        published: settings,
        published_at: now,
        published_by: who,
        version: page.version + 1,
        revisions: [revision, ...page.revisions].slice(0, REVISIONS_KEPT),
      });
      writePage(page);
      // The real backend would now ask the website to refresh /company/<slug> (see API.md)
      return send(res, 200, { version: page.version, published_at: now, published_by: who, revision: revisionMeta(revision) });
    }

    case "POST unpublish": {
      if (!page.published) return send(res, 200, { version: page.version, published_at: null });
      page.published = null;
      page.published_at = null;
      page.published_by = null;
      page.version += 1;
      writePage(page);
      return send(res, 200, { version: page.version, published_at: null });
    }

    case "GET revisions": {
      return send(res, 200, { results: page.revisions.map(revisionMeta) });
    }

    case "GET revisions/:id": {
      const revision = page.revisions.find((r) => r.id === parts[4]);
      if (!revision) return error(res, 404, "not_found", "No such revision.");
      return send(res, 200, revision);
    }

    case "POST images": {
      const body = await readBody(req, MAX_IMAGE_BYTES + 64 * 1024);
      const file = parseMultipart(body, req.headers["content-type"]);
      if (!file) return error(res, 400, "no_image", 'Send the image as multipart/form-data, field "image".');
      if (!IMAGE_TYPES[file.type]) return error(res, 415, "unsupported_type", "Images must be JPEG, PNG, WebP or GIF.");
      if (file.data.length > MAX_IMAGE_BYTES) return error(res, 413, "too_large", "Images must be 5 MB or less.");
      const dir = join(UPLOADS, page.slug);
      mkdirSync(dir, { recursive: true });
      const name = `${randomUUID()}${IMAGE_TYPES[file.type]}`;
      writeFileSync(join(dir, name), file.data);
      return send(res, 201, { url: `${PUBLIC_URL}/uploads/${page.slug}/${name}`, width: null, height: null });
    }

    default:
      return error(res, 405, "method_not_allowed", `${req.method} isn't supported here.`);
  }
}

createServer((req, res) => {
  const started = Date.now();
  res.on("finish", () => console.log(`${req.method} ${req.url} → ${res.statusCode} (${Date.now() - started} ms)`));
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) error(res, err.status || 500, err.code || (err.status === 413 ? "too_large" : "server_error"), err.message);
  });
}).listen(PORT, () => {
  console.log(`Company page API (local) on ${PUBLIC_URL}  · auth: ${AUTH_REQUIRED ? "required" : "open"}  · data: ./data`);
});
