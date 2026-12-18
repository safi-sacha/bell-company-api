# Company page API

A company admin customises the company's public page in the recruiter dashboard. They can change the header, sections, blocks, colours, fonts and every tab. The website then shows the published version at `/company/<slug>`.

This document is what the backend needs to build. The frontend is finished and already calls these endpoints. `server.js` in this folder is a working local version of the same API: when in doubt, its behaviour is the reference.

- [1. How it works](#1-how-it-works)
- [2. Data model](#2-data-model)
- [3. Endpoints](#3-endpoints)
- [4. Errors](#4-errors)
- [5. Settings JSON](#5-settings-json)
- [6. Images](#6-images)
- [7. Refreshing the website after publish](#7-refreshing-the-website-after-publish)
- [8. Checklist](#8-checklist)

---

## 1. How it works

```
Recruiter dashboard (editor)           Backend                       Website
───────────────────────────            ─────────────────────         ──────────────────────
open editor ─── GET  draft/ ─────────▶ draft + published
edit (autosave every change, 0.8 s)
            ─── PUT  draft/ ─────────▶ save draft, version+1
upload photo ── POST images/ ────────▶ store file, return URL
Publish ─────── POST publish/ ───────▶ published = draft,
                                       new revision
                                       ── POST /company-page/revalidate ──▶ rebuilds /company/<slug>
                                                                            GET <slug>/ (public)
```

- **Draft and published are separate.** Autosave only changes the draft. Visitors see the published settings until the admin clicks Publish.
- **The page is one JSON document** (`settings`). The backend stores it, versions it and returns it. It doesn't need to understand what's inside: the frontend fills in anything missing with defaults. Section 5 describes the document so you can validate it if you want to.
- **No published page means the standard page.** If a company has never published, or has unpublished, the public endpoint returns 404 and the website shows today's standard company page. Nothing changes for companies that never use the editor.

---

## 2. Data model

Two tables, plus image storage. Django-style:

```python
class CompanyPage(models.Model):
    company        = models.OneToOneField(Company, on_delete=models.CASCADE, related_name="custom_page")

    # Draft: what the editor saves (autosave). Never shown to visitors.
    draft             = models.JSONField(null=True, blank=True)
    draft_updated_at  = models.DateTimeField(null=True, blank=True)
    draft_updated_by  = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")

    # Published: what the website shows. null = use the standard company page.
    published         = models.JSONField(null=True, blank=True)
    published_at      = models.DateTimeField(null=True, blank=True)
    published_by      = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")

    # Goes up by 1 on every write (draft save, publish, unpublish). Used to detect
    # two people editing at once (see "Optimistic concurrency" below).
    version           = models.PositiveIntegerField(default=0)

    created_at        = models.DateTimeField(auto_now_add=True)
    updated_at        = models.DateTimeField(auto_now=True)


class CompanyPageRevision(models.Model):
    """One per publish, newest first. Admins can restore one into the draft."""
    id            = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    page          = models.ForeignKey(CompanyPage, on_delete=models.CASCADE, related_name="revisions")
    settings      = models.JSONField()
    published_at  = models.DateTimeField()
    published_by  = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")

    class Meta:
        ordering = ["-published_at"]


class CompanyPageImage(models.Model):   # optional: only if you want to track or clean up uploads
    id          = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company     = models.ForeignKey(Company, on_delete=models.CASCADE)
    file        = models.ImageField(upload_to="company-pages/%Y/%m/")
    width       = models.PositiveIntegerField(null=True)
    height      = models.PositiveIntegerField(null=True)
    uploaded_by = models.ForeignKey(User, null=True, on_delete=models.SET_NULL)
    created_at  = models.DateTimeField(auto_now_add=True)
```

Notes:

- Create the `CompanyPage` row lazily, on the first `PUT draft/`. `GET draft/` for a company without a row returns the empty shape shown below, not 404.
- Keep the latest **50 revisions** per company and delete older ones when you add a new one.
- `published_by` and `draft_updated_by` are **display names** in the API responses (for example "Priya Sharma"), not IDs. The editor shows "Published 10 Dec, 2:18 PM by Priya Sharma".

---

## 3. Endpoints

Base path: `/api/company-page/<slug>/`, where `<slug>` is the company's public slug (the same slug as `/api/company/companies/<slug>/`). All paths end with a slash.

| Method | Path | Who | What |
|---|---|---|---|
| GET  | `/api/company-page/<slug>/` | **Public** | The published settings (website) |
| GET  | `/api/company-page/<slug>/draft/` | Admin | Draft, published state, revision list (editor opens) |
| PUT  | `/api/company-page/<slug>/draft/` | Admin | Save the draft (autosave) |
| POST | `/api/company-page/<slug>/publish/` | Admin | Publish the draft |
| POST | `/api/company-page/<slug>/unpublish/` | Admin | Go back to the standard page |
| GET  | `/api/company-page/<slug>/revisions/` | Admin | List revisions |
| GET  | `/api/company-page/<slug>/revisions/<id>/` | Admin | One revision, with its settings |
| POST | `/api/company-page/<slug>/images/` | Admin | Upload an image |

### Auth

- **Public endpoint:** no auth. Safe to cache (the local server sends `Cache-Control: public, max-age=60`).
- **Admin endpoints:** the recruiter dashboard sends `Authorization: Bearer <recruiter access token>`, the same token as every other recruiter API call. Allow the request only if the user is a **recruiter with the admin role in the company that owns `<slug>`**. Otherwise:
  - no or invalid token → `401`
  - signed in but not an admin of this company → `403`
- **CORS:** the recruiter dashboard (`dashboard.bell.careers`, `localhost:5173`) calls these endpoints from the browser. Allow `Authorization` and `Content-Type` headers, and the GET, PUT and POST methods. If the endpoints are on the same API host as the other recruiter APIs, the existing CORS setup already covers this.

### Optimistic concurrency (`version`)

Two admins may have the editor open at once, so every write that changes the draft sends the `version` the editor last saw:

- If it matches the stored `version`: apply the write, add 1 to `version` and return the new one.
- If it doesn't match: **409** `version_conflict` (see [Errors](#4-errors)). The editor then shows "Changed elsewhere: reload".
- If `version` is missing or `null`: apply the write without checking.

`version` starts at `0` and goes up on every `PUT draft/`, `publish/` and `unpublish/`.

---

### GET `/api/company-page/<slug>/` (public)

What the website renders.

**200**

```json
{
  "slug": "sacha",
  "settings": { "schemaVersion": 1, "template": "bell", "accent": "#055E54", "...": "see section 5" },
  "published_at": "2026-12-10T08:48:12.511Z"
}
```

**404** when the company has nothing published (never published, or unpublished). The website then shows the standard page.

```json
{ "code": "not_published", "detail": "This company has no published page." }
```

The website treats any error the same way (it falls back to the standard page), so a failure here never breaks the company page.

---

### GET `/api/company-page/<slug>/draft/` (admin)

Everything the editor needs when it opens. `revisions` holds metadata only, without the settings.

**200**

```json
{
  "slug": "sacha",
  "version": 7,
  "draft": { "schemaVersion": 1, "...": "settings, section 5" },
  "draft_updated_at": "2026-12-10T09:02:40.118Z",
  "draft_updated_by": "Priya Sharma",
  "published": { "schemaVersion": 1, "...": "settings, section 5" },
  "published_at": "2026-12-10T08:48:12.511Z",
  "published_by": "Priya Sharma",
  "revisions": [
    { "id": "1f0b6c7e-6a0e-4b0c-9a55-1b9f2a7c3d10", "published_at": "2026-12-10T08:48:12.511Z", "published_by": "Priya Sharma" }
  ]
}
```

For a company that has never saved anything (no row), return the empty shape:

```json
{
  "slug": "sacha",
  "version": 0,
  "draft": null,
  "draft_updated_at": null,
  "draft_updated_by": null,
  "published": null,
  "published_at": null,
  "published_by": null,
  "revisions": []
}
```

`draft: null` makes the editor start from the default page.

---

### PUT `/api/company-page/<slug>/draft/` (admin)

Autosave. The editor calls this about 0.8 s after the admin stops changing things, so expect several calls a minute while someone edits. Keep it fast.

**Request**

```json
{
  "settings": { "schemaVersion": 1, "...": "the whole settings document, section 5" },
  "version": 7
}
```

It always sends the **whole** document, not a patch: replace `draft` with it.

**200**

```json
{ "version": 8, "draft_updated_at": "2026-12-10T09:03:01.004Z", "draft_updated_by": "Priya Sharma" }
```

**Errors:** `400 invalid_settings`, `409 version_conflict`, `413 too_large`.

---

### POST `/api/company-page/<slug>/publish/` (admin)

**Request**: the editor sends the settings it shows, which are the latest draft.

```json
{
  "settings": { "schemaVersion": 1, "...": "section 5" },
  "version": 8
}
```

If `settings` is missing, publish the stored draft.

**In one transaction:**

1. Check `version` (409 if stale).
2. Set `draft` and `published` to `settings`; `published_at` = now, `published_by` = the user; same for `draft_updated_*`.
3. Create a `CompanyPageRevision` with the same settings, and trim to 50.
4. `version += 1`.
5. After commit, tell the website to refresh (see [section 7](#7-refreshing-the-website-after-publish)).

**200**

```json
{
  "version": 9,
  "published_at": "2026-12-10T09:05:44.270Z",
  "published_by": "Priya Sharma",
  "revision": { "id": "5c1d8e0a-3f6b-4e57-8a0c-9d2f7b1e4a66", "published_at": "2026-12-10T09:05:44.270Z", "published_by": "Priya Sharma" }
}
```

---

### POST `/api/company-page/<slug>/unpublish/` (admin)

Takes the custom page down. The website goes back to the standard page; the draft and revisions are kept.

**Request:** `{}`

1. Set `published`, `published_at` and `published_by` to `null`.
2. `version += 1`.
3. Tell the website to refresh (section 7).

If nothing is published, return 200 and change nothing.

**200**

```json
{ "version": 10, "published_at": null }
```

---

### GET `/api/company-page/<slug>/revisions/` (admin)

**200**

```json
{
  "results": [
    { "id": "5c1d8e0a-3f6b-4e57-8a0c-9d2f7b1e4a66", "published_at": "2026-12-10T09:05:44.270Z", "published_by": "Priya Sharma" },
    { "id": "1f0b6c7e-6a0e-4b0c-9a55-1b9f2a7c3d10", "published_at": "2026-12-10T08:48:12.511Z", "published_by": "Priya Sharma" }
  ]
}
```

Newest first, without pagination (at most 50).

### GET `/api/company-page/<slug>/revisions/<id>/` (admin)

**200**

```json
{
  "id": "1f0b6c7e-6a0e-4b0c-9a55-1b9f2a7c3d10",
  "settings": { "schemaVersion": 1, "...": "section 5" },
  "published_at": "2026-12-10T08:48:12.511Z",
  "published_by": "Priya Sharma"
}
```

**404** `not_found` if the revision doesn't exist or belongs to another company.

Restoring a revision is done by the frontend: it loads the revision, puts its settings in the draft and saves with `PUT draft/`. No extra endpoint is needed.

---

### POST `/api/company-page/<slug>/images/` (admin)

Covers, team photos, quote photos and block images. The frontend resizes images before uploading: the longest side is at most 1600 px (400 px for portraits), mostly as JPEG.

**Request:** `multipart/form-data` with one file in the field **`image`**.

**201**

```json
{ "url": "https://cdn.bell.careers/company-pages/2026/12/7f3c2a9e.jpg", "width": 1600, "height": 900 }
```

`width` and `height` are optional; `null` is fine.

**Rules:**

- JPEG, PNG, WebP or GIF; otherwise `415 unsupported_type`.
- At most 5 MB; otherwise `413 too_large`.
- No file in `image` → `400 no_image`.

**The URL must be public and must not expire.** It is saved inside the settings JSON and shown to every visitor for as long as the page is published, so a signed S3 URL that expires after an hour breaks the page. Use a public bucket path or CDN URL. See [section 6](#6-images).

---

## 4. Errors

Every error has the same shape:

```json
{ "code": "version_conflict", "detail": "The page was changed since you loaded it." }
```

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_json` | Body isn't JSON |
| 400 | `invalid_settings` | `settings` missing, not an object, or `schemaVersion` not an integer |
| 400 | `no_image` | Upload without a file in field `image` |
| 400 | `invalid_slug` | Slug has characters other than letters, numbers and `-` |
| 401 | `not_authenticated` | No or invalid token |
| 403 | `permission_denied` | Not an admin of this company |
| 404 | `not_published` | Public endpoint, nothing published |
| 404 | `not_found` | Unknown company, revision or endpoint |
| 405 | `method_not_allowed` | Wrong method |
| 409 | `version_conflict` | `version` is stale (see below) |
| 413 | `too_large` | Settings over 1 MB, or an image over 5 MB |
| 415 | `unsupported_type` | Image isn't JPEG, PNG, WebP or GIF |

For an unknown company slug, admin endpoints can return either `404 not_found` or `403`. The editor shows an error either way.

**409 `version_conflict`** also says who changed the page, so the editor can tell the admin:

```json
{
  "code": "version_conflict",
  "detail": "The page was changed since you loaded it.",
  "version": 12,
  "draft_updated_at": "2026-12-10T09:10:03.551Z",
  "draft_updated_by": "Rahul Verma"
}
```

The frontend reads `code` and the HTTP status. `detail` is only for logs. If you use DRF's default `{"detail": "..."}` for 401 and 403, that's fine; please keep `code` on the others.

---

## 5. Settings JSON

The whole page is one JSON object. A complete real example is in [`examples/settings.example.json`](examples/settings.example.json).

**The backend doesn't need to validate the contents.** Missing or unknown keys are fine: the frontend fills in defaults for anything missing and ignores anything it doesn't know. Recommended minimum checks:

- `settings` is a JSON object.
- It is at most 1 MB serialised.
- `schemaVersion`, if present, is an integer.

`schemaVersion` is `1` today. If the shape ever changes incompatibly, the frontend will bump it and migrate old documents itself.

### Top level

| Key | Type | Values / meaning |
|---|---|---|
| `schemaVersion` | int | `1` |
| `template` | string | `"bell"` (the only template for now) |
| `accent` | string | Brand colour, hex, for example `"#055E54"` |
| `font` | string | `default` \| `modern` \| `elegant` \| `friendly` \| `tech` |
| `corners` | string | `default` \| `sharp` \| `soft` \| `round` |
| `spacing` | string | `default` \| `compact` \| `airy` |
| `pageBg` | string | `default` \| `white` \| `tint` \| `custom` |
| `pageBgColor` | string \| null | Hex, used when `pageBg` is `custom` |
| `cardStyle` | string | `default` \| `flat` \| `outline` \| `raised` |
| `header` | object | The header, shared by every tab ([below](#header)) |
| `sections` | object | Overview tab: built-in sections on or off, `{ "<sectionId>": true \| false }` |
| `blocks` | object | Overview tab: sections the company added, `{ "<blockId>": Block }` |
| `styles` | object | Overview tab: per-section look, `{ "<sectionId or blockId>": Style }` |
| `layout` | object | Order and columns of sections ([below](#layout)) |
| `pages` | object | The other tabs: `{ "jobs" \| "life" \| "updates": { sections, blocks, styles } }` |
| `hiddenTabs` | string[] | Tabs not shown on the live page, for example `["updates"]` |
| `text` | object | Headings and labels the company rewrote, `{ "<key>": "text" }`, for example `{ "tab_life": "Life at SACHA" }` |
| `values` | object[] | The Core values section's items: `[{ "title", "body" }]` |
| `photoOrder` | string[] | The company's own photo IDs, in order; the first is featured |
| `crops` | object | Which part of a photo shows, for photos the company repositioned ([below](#photo-positions)) |

### Tabs

The website has four tabs: `overview`, `jobs` (Open Jobs), `life` (Life & Culture) and `updates`.

- The **Overview** tab's content is at the top level: `sections`, `blocks`, `styles`.
- Each other tab has the same three keys under `pages.<tab>`.
- `header`, colours, fonts, `text` and `layout` are shared by all tabs.

### Built-in sections

These sections are filled from the company's existing profile (description, photos, jobs, offices…). Settings only switch them on or off and style them. Their IDs are:

`about`, `stats`, `details`, `gallery`, `perks`, `jobs`, `offices`, `socials`, `people`, `join`, `videos`, `values`, `jobsApp` (the job search on the Open Jobs tab), `updatesApp` (the social feed on the Updates tab).

### Blocks (sections the company adds)

IDs start with `c_`, for example `c_mt1mqct`. A block is `{ "type": "...", "data": { ... } }`:

| `type` | `data` |
|---|---|
| `text` | `{ heading, body }` |
| `imageText` | `{ heading, body, image }` |
| `video` | `{ heading, url, caption }` (`url` is a YouTube link) |
| `quote` | `{ quote, name, role, photo }` |
| `team` | `{ heading, members: [{ name, role, photo }] }` |
| `faq` | `{ heading, items: [{ q, a }] }` |
| `cta` | `{ heading, body, button, link }` |

Image fields (`image`, `photo`, `header.cover`) hold one of:

- an uploaded image URL (from `POST images/`)
- `"photo:<id>"`: one of the company's existing profile photos
- `null`

### Style (per section or block, all optional)

| Key | Values |
|---|---|
| `variant` | The section's layout, for example `cards`, `list`, `grid`, `banner`, `accordion`; it depends on the section |
| `background` | `default` \| `white` \| `tint` \| `brand` \| `dark` \| `image` \| `custom` |
| `bgColor` | Hex, used when `background` is `custom` |
| `bgImage` | Image URL, used when `background` is `image` |
| `columns` | int, for galleries, perks, jobs, team and stats |
| `visibility` | `desktop` \| `mobile` (missing = everywhere) |

### Layout

Each tab's page is a stack of **rows**, and each row has 1 to 3 **columns**. Admins can:
- give a block the full page width (a row with one column)
- change a row's columns
- drag the column widths
- set each block's width inside its column

`layout` is keyed by the tab's template: `bell` (Overview), `bell-jobs`, `bell-life`, `bell-updates`.

```json
"layout": {
  "bell": {
    "rows": [
      { "id": "r_6fu9xta", "cols": ["z_c7d39jb"] },
      { "id": "r_main", "cols": ["main", "side"], "split": [1.66, 1] }
    ],
    "zones": {
      "z_c7d39jb": ["about"],
      "main": ["stats", "details", "c_mt1mqct"],
      "side": ["people", "offices", "join"]
    },
    "widths": { "details": 6 }
  }
}
```

| Key | Meaning |
|---|---|
| `rows` | Top to bottom. `id`: any unique string. `cols`: the IDs of its columns, 1 to 3. `split`: optional relative widths of the columns (`[1.66, 1]` = 62% / 38%; missing = equal). |
| `zones` | Each column's section and block IDs, top to bottom. |
| `widths` | A block's width inside its column, in twelfths: `3`, `4`, `6`, `8` or `9` (12, full width, is the default and isn't stored). Narrower blocks sit side by side. Phones show every block full width, and columns one under the other. Older pages may hold `"half"`, which means `6`. |

If `rows` is missing, the frontend uses the tab's default: one row with today's two columns (`main` and `side`) for Overview and Life & Culture, and one column (`main`) for the others. Sections and blocks that aren't listed in any column are placed by the frontend.

### Photo positions

Companies can drag a photo inside its frame and zoom in, to choose what shows: `crops` holds one entry per photo they changed.

```json
"crops": {
  "cover": { "src": "https://cdn.bell.careers/company-pages/sacha/7f3c2a9e.jpg", "x": 50, "y": 62.5, "zoom": 1 },
  "about": { "src": "https://…/team.jpg", "x": 81.4, "y": 20.3, "zoom": 1.5 }
}
```

| Key | Meaning |
|---|---|
| key | Which photo: `cover` (the header), `about` (the About photo), `img:<blockId>` (an Image + text block), `bg:<sectionOrBlockId>` (a section's background photo) |
| `x`, `y` | 0–100: the point of the photo kept in view (50, 50 = centred) |
| `zoom` | 1–3 |
| `src` | The photo the position was set for. If the company picks another photo, the entry no longer applies and the new photo starts centred. |

### Header

All keys are optional.

| Key | Values |
|---|---|
| `layout` | `classic` \| `hero` \| `split` \| `minimal` |
| `align` | `left` \| `center` |
| `surface` | `white` \| `tint` \| `brand` \| `dark` (behind the text, every layout except Hero) |
| `textTone` | `auto` \| `light` \| `dark` |
| `coverType` | `image` \| `color` \| `gradient` \| `video` \| `none` |
| `cover` | Image (see above); `null` = the company's current cover |
| `coverColor`, `coverColor2` | Hex or `null` (solid colour, gradient end) |
| `video` | YouTube link or `null` |
| `pattern` | `none` \| `dots` \| `grid` \| `diagonal` \| `waves` |
| `coverHeight` | px |
| `coverDim` | 0–90, how much the cover is darkened, % |
| `focal` | 0–100, older vertical position of the cover photo; `crops.cover` replaces it |
| `showLogo`, `logoFrame`, `showBadge`, `showTagline`, `showSocials`, `showFollow`, `showJobsButton` | bool |
| `logoSize` | `s` \| `m` \| `l` |
| `logoShape` | `rounded` \| `circle` \| `square` |
| `nameSize` | `s` \| `m` \| `l` |
| `meta` | `{ category, location, type }`, bools |
| `stats` | `{ employees, followers }`, bools |
| `buttons` | `[{ id, label, url, style: "solid" \| "outline" \| "link" }]` |
| `announce`, `announceStyle`, `announceLink` | Announcement bar: bool, `brand` \| `dark` \| `light`, URL |
| `tabs`, `tabsStyle`, `tabsAlign`, `tabsSticky` | Tabs bar: bool, `underline` \| `pills` \| `boxed`, `left` \| `center`, bool |
| `style`, `overlay` | Older keys, still read; ignore them |

### Security note

`settings` is rendered by React, which escapes all text, so HTML in a heading is shown as text, not run. URLs in `link`, `url`, `buttons[].url` and `announceLink` are links that visitors click. The frontend only renders `http(s):`, `mailto:`, `tel:`, `#` and relative links, and replaces any other scheme (`javascript:`, `data:`…) with `#`. Rejecting those schemes on save as well would be a good extra safeguard.

---

## 6. Images

- Store uploads in the same bucket as other company media, under a path like `company-pages/<company_id>/<uuid>.<ext>`.
- Return a **public, permanent** URL. Signed URLs expire, and a page published today would show broken images tomorrow.
- Serve them with a long cache (`Cache-Control: public, max-age=31536000, immutable`): every upload gets a new name, so the file never changes.
- Don't delete images when a block or cover is removed, because revisions may still use them. Clean-up can come later: an image no revision, draft or published page references is safe to delete.

---

## 7. Refreshing the website after publish

The website caches each company page for up to an hour. After a successful **publish** or **unpublish**, call the website so the change shows at once:

```http
POST https://www.bell.careers/company-page/revalidate
Authorization: Bearer <COMPANY_PAGE_REVALIDATE_SECRET>
Content-Type: application/json

{ "slug": "sacha" }
```

- **200** `{"revalidated": "sacha"}`
- **401** wrong secret
- **400** no slug

The secret is a shared random string, set as `COMPANY_PAGE_REVALIDATE_SECRET` on both the backend and the website.

Make the call **after the transaction commits**, with a short timeout (a few seconds). If it fails, log the error and don't fail the publish: the page still updates within the hour. A background task (Celery or similar) is ideal.

---

## 8. Checklist

- [ ] `CompanyPage` and `CompanyPageRevision` models and migrations
- [ ] Public `GET /api/company-page/<slug>/`: 200 with settings, 404 `not_published`
- [ ] Admin endpoints: auth = recruiter admin of that company (401 / 403)
- [ ] `GET draft/` returns the empty shape when there's no row
- [ ] `PUT draft/` replaces the draft, checks and increments `version`, returns 409 with `draft_updated_by`
- [ ] `publish/` is transactional, creates a revision, trims to 50, then calls the website
- [ ] `unpublish/` sets `published` to null, then calls the website
- [ ] `revisions/` and `revisions/<id>/`
- [ ] `images/`: multipart field `image`, ≤ 5 MB, JPEG / PNG / WebP / GIF, public permanent URL
- [ ] Settings limited to 1 MB; `published_by` and `draft_updated_by` as display names
- [ ] CORS for the recruiter dashboard
- [ ] `COMPANY_PAGE_REVALIDATE_SECRET` shared with the website

To check your implementation against the frontend: point `VITE_COMPANY_PAGE_API_URL` (recruiter dashboard) and `NEXT_PUBLIC_COMPANY_PAGE_API_URL` (website) at your server instead of the local one; see the README.
