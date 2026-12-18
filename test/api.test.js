// Contract test for the company page API (API.md).
//
//   npm test                                   starts server.js on a free port with empty temp storage
//   API_URL=https://api.example.com \
//   API_TOKEN=<admin token> SLUG=<company slug> npm test
//                                              runs the same checks against another server, for
//                                              example the real backend. It publishes, then unpublishes,
//                                              that company's page: use a test company.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

const SLUG = process.env.SLUG || "contract-test";
const TOKEN = process.env.API_TOKEN || "local-test-token";
let base = process.env.API_URL?.replace(/\/+$/, "");
let server;
let storage;

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

before(async () => {
  if (base) return;
  storage = mkdtempSync(join(tmpdir(), "company-page-api-"));
  const port = await freePort();
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "server.js")], {
    env: { ...process.env, PORT: String(port), AUTH: "required", DATA_DIR: join(storage, "data"), UPLOADS_DIR: join(storage, "uploads") },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server.js didn't start");
});

after(() => {
  server?.kill();
  if (storage) rmSync(storage, { recursive: true, force: true });
});

const url = (path = "") => `${base}/api/company-page/${SLUG}/${path}`;
async function call(path, { method = "GET", body, auth = true, form } = {}) {
  const headers = { Accept: "application/json" };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url(path), { method, headers, body: form || (body !== undefined ? JSON.stringify(body) : undefined) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const settings = (accent) => ({ schemaVersion: 1, template: "bell", accent, header: { layout: "hero" }, sections: { about: true } });

test("the whole flow: draft, conflict, publish, revisions, images, unpublish", async (t) => {
  let version;

  await t.test("admin endpoints need a token", async () => {
    const res = await call("draft/", { auth: false });
    assert.equal(res.status, 401);
  });

  await t.test("GET draft/ returns the editor's shape", async () => {
    const res = await call("draft/");
    assert.equal(res.status, 200);
    for (const key of ["version", "draft", "published", "published_at", "published_by", "revisions"]) assert.ok(key in res.body, `missing ${key}`);
    assert.ok(Number.isInteger(res.body.version));
    assert.ok(Array.isArray(res.body.revisions));
    version = res.body.version;
  });

  await t.test("PUT draft/ saves and bumps version", async () => {
    const res = await call("draft/", { method: "PUT", body: { settings: settings("#055E54"), version } });
    assert.equal(res.status, 200);
    assert.equal(res.body.version, version + 1);
    assert.ok(res.body.draft_updated_at);
    version = res.body.version;
    const again = await call("draft/");
    assert.equal(again.body.draft.accent, "#055E54");
    assert.equal(again.body.version, version);
  });

  await t.test("a stale version is a 409 version_conflict", async () => {
    const res = await call("draft/", { method: "PUT", body: { settings: settings("#E11D48"), version: version - 1 } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "version_conflict");
    assert.equal(res.body.version, version);
  });

  await t.test("settings must be an object", async () => {
    const res = await call("draft/", { method: "PUT", body: { settings: "nope", version } });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "invalid_settings");
  });

  let revisionId;
  await t.test("POST publish/ publishes and records a revision", async () => {
    const res = await call("publish/", { method: "POST", body: { settings: settings("#2563EB"), version } });
    assert.equal(res.status, 200);
    assert.equal(res.body.version, version + 1);
    assert.ok(res.body.published_at);
    assert.ok(res.body.revision?.id);
    version = res.body.version;
    revisionId = res.body.revision.id;
  });

  await t.test("the public GET returns the published settings without auth", async () => {
    const res = await call("", { auth: false });
    assert.equal(res.status, 200);
    assert.equal(res.body.settings.accent, "#2563EB");
    assert.ok(res.body.published_at);
  });

  await t.test("revisions: list and one with its settings", async () => {
    const list = await call("revisions/");
    assert.equal(list.status, 200);
    assert.equal(list.body.results[0].id, revisionId);
    assert.ok(!("settings" in list.body.results[0]), "the list carries metadata only");
    const one = await call(`revisions/${revisionId}/`);
    assert.equal(one.status, 200);
    assert.equal(one.body.settings.accent, "#2563EB");
  });

  await t.test("POST images/ returns a public URL", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const form = new FormData();
    form.append("image", new Blob([png], { type: "image/png" }), "pixel.png");
    const res = await call("images/", { method: "POST", form });
    assert.equal(res.status, 201);
    assert.match(res.body.url, /^https?:\/\//);
    const image = await fetch(res.body.url);
    assert.equal(image.status, 200, "the URL works without a token");
  });

  await t.test("images must be images", async () => {
    const form = new FormData();
    form.append("image", new Blob(["hello"], { type: "text/plain" }), "a.txt");
    const res = await call("images/", { method: "POST", form });
    assert.equal(res.status, 415);
  });

  await t.test("POST unpublish/ takes the page down", async () => {
    const res = await call("unpublish/", { method: "POST", body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.published_at, null);
    const pub = await call("", { auth: false });
    assert.equal(pub.status, 404);
    assert.equal(pub.body.code, "not_published");
    const draft = await call("draft/");
    assert.equal(draft.body.draft.accent, "#2563EB", "the draft is kept");
  });
});
