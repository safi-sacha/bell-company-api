# company_page_api (local)

A local stand-in for the company page backend. With it, the recruiter dashboard (editor) and the website (published page) can be tried end to end before the real endpoints exist.

- **[API.md](API.md)** is the spec for the backend: models, endpoints, JSON and errors.
- **[examples/settings.example.json](examples/settings.example.json)** is a complete page document.
- `server.js` implements API.md with no dependencies: pages are stored as JSON files in `./data` and uploaded images in `./uploads`. **Not for production**: any token counts as an admin.

## Run it

```bash
cd ~/projects/company_page_api
npm start            # or: npm run dev  (restarts on changes)
# → Company page API (local) on http://localhost:4010
```

Node 20 or newer; there's nothing to install.

| Env var | Default | |
|---|---|---|
| `PORT` | `4010` | |
| `PUBLIC_URL` | `http://localhost:<PORT>` | Used to build uploaded image URLs |
| `AUTH` | open | `required`: admin endpoints need an `Authorization` header (any value) |
| `DATA_DIR`, `UPLOADS_DIR` | `./data`, `./uploads` | Where pages and images are stored |

- **See what's stored:** `curl localhost:4010/health` lists the companies; `data/<slug>.json` holds each company's draft, published settings and revisions.
- **Start over:** stop the server, then `rm -rf data uploads`.

## Point the apps at it

**Recruiter dashboard** (`.env`):

```
VITE_COMPANY_PAGE_API_URL=http://localhost:4010
```

**Website** (`.env`):

```
NEXT_PUBLIC_COMPANY_PAGE_API_URL=http://localhost:4010
```

**Shared components:** both apps need the `@BeLimit-less/utils` build that includes `company-page`. Until that version is published, link your local copy:

```bash
cd ~/projects/utils
npm run build && npm run link:apps
```

Then restart both dev servers.

**Try it:**

1. Recruiter dashboard → Settings → **Company page** (`http://localhost:5173/recruiter/settings/company-page`). Edit, and the draft autosaves. Click **Publish**.
2. Website → `http://localhost:3000/company/<slug>` shows the published page.
3. In the editor, choose ⋮ → **Unpublish**, and the website shows the standard page again.

The website caches company pages for up to an hour in production builds. `next dev` doesn't cache, so you see changes on reload.

## Tests

```bash
npm test
```

This starts the server with empty temporary storage and checks every endpoint against API.md.

The same checks run against any implementation, for example the real backend on a test company:

```bash
API_URL=https://dev.bell.careers API_TOKEN=<recruiter admin token> SLUG=<test company slug> npm test
```
