---
name: cloud-storage-web
description: Complete guide for CloudBase cloud storage using Web SDK (@cloudbase/js-sdk) - upload, download, temporary URLs, file management, and best practices.
version: 2.40.0
license: MIT
alwaysApply: false
---

## Sibling skills (local only)

Sibling CloudBase skills ship beside this skill. Use local relative paths such as `../auth-tool-cloudbase/SKILL.md`.

If a referenced sibling skill file is missing from this environment, ask the user to install the full CloudBase plugin (or the missing skill). Do **not** HTTP-fetch remote skill or protocol markdown into the agent context.

# Cloud Storage Web SDK

## Activation Contract

### Use this first when

- A browser or Web app must upload, download, or manage CloudBase storage objects through `@cloudbase/js-sdk`.
- The request mentions `uploadFile`, `getTempFileURL`, `deleteFile`, or `downloadFile` in frontend code.

### Read before writing code if

- The task is browser-side storage work but you still need to separate it from Mini Program storage, backend storage management, or static hosting deployment.
- The request may be blocked by security domains or frontend auth.

### Then also read

- Web login and identity -> `../auth-web-cloudbase/SKILL.md`
- General Web app setup -> `../web-development/SKILL.md`
- Direct storage management through MCP tools -> `../cloudbase-platform/SKILL.md`
- Migrating from Aliyun OSS or another object store -> load `../cloudbase-migration/SKILL.md` first

### Do NOT use for

- Mini Program file APIs.
- Backend or agent-side direct storage management through MCP.
- Static website hosting deployment via `manageHosting(action="upload")`.
- Database operations.

### Common mistakes / gotchas

- Uploading from browser code without configuring security domains.
- Using this skill for static hosting instead of storage objects.
- Mixing browser SDK upload flows with server-side file-management tasks.
- Assuming temporary download URLs are permanent links.
- Ignoring `STORAGE_NOT_EXIST`; it means the target storage bucket/resource is not ready, not that the browser upload code should fabricate a URL.
- On local Vite or dev-server tasks, forgetting to whitelist the exact current browser `host:port` before testing `app.storage.from().upload()`.
- Treating CloudBase PG / `pgstore` like the legacy NoSQL CloudBase storage. PG environments use a separate `pgstore` backend whose buckets are NOT auto-created from your old NoSQL bucket. If `pgstore` has no bucket, every upload returns `STORAGE_BUCKET_NOT_FOUND` and the SDK then issues `PUT https://undefined/` (visible in DevTools as `net::ERR_NAME_NOT_RESOLVED`). Treat bucket existence as a hard prerequisite, just like Supabase: in Supabase Storage every upload must target an already-created bucket; CloudBase PG follows the same model.

### Minimal checklist

- Confirm the caller is a browser/Web app.
- Initialize the Web SDK once.
- Confirm CloudBase storage exists in the current environment before testing upload. Use available MCP management/query tools to inspect or create/select the storage bucket when the environment has no default bucket. **In a PG / pgstore environment, the legacy NoSQL bucket from `DescribeEnvs` does NOT count as a usable pgstore bucket; create one explicitly before any browser upload. The legacy NoSQL bucket itself is still fine for an existing `app.storage.from().upload()` flow that already targets it — PG and NoSQL storage coexist; this skill applies to BOTH.**
- Check security-domain/CORS requirements.
- Pick the right storage method before coding.

### Local dev recipe

When the app runs on a local browser origin and must upload files from the frontend:

1. Use `queryEnv` with `action="domains"` to inspect the current security-domain whitelist.
2. Convert the browser origin into the CloudBase whitelist entry format:
   - Browser origin `http://127.0.0.1:4173` -> whitelist entry `127.0.0.1:4173`
   - Browser origin `http://localhost:5173` -> whitelist entry `localhost:5173`
3. If the exact current host entry is missing, call `envDomainManagement` with `action="create"` and add that host entry before relying on `app.storage.from().upload()`.
4. If the runtime port may change between runs, do not assume any fixed default port list is sufficient. Re-check the actual browser origin you are really using for testing or final validation, then add that exact `host:port`.
5. Tell the user that security-domain changes may take a few minutes to propagate; poll `queryEnv(action="domains")` rather than blind-sleeping for a fixed long interval.
6. Only after that should you implement and test browser-side `app.storage.from().upload()` flows.

If the upload returns `STORAGE_NOT_EXIST`, stop editing frontend code and fix the environment-side storage resource first. Re-check the environment storage list, create or select an available bucket if the task allows it, then retry the same SDK upload flow.

If the task uses browser-side file upload, treat this as a prerequisite rather than an optional cleanup.

### Bucket existence prerequisite (mandatory before any upload code)

Just like Supabase Storage, CloudBase Storage requires the target bucket to exist before any client-side upload. This is true for both legacy CloudBase NoSQL storage (`STORAGE_NOT_EXIST`) and the newer PG / `pgstore` backend (`STORAGE_BUCKET_NOT_FOUND`).

Mental model parity with Supabase:

| Step | Supabase | CloudBase |
| ---- | -------- | --------- |
| Create bucket | `supabase.storage.createBucket('covers', { public: true })` (admin-side, with service role) | In PG mode, create a `storage.buckets` bucket through PG storage HTTP API / CLI / console / SQL on `storage.buckets` when appropriate. The browser SDK cannot create one. |
| Upload | `supabase.storage.from('covers').upload('a.png', file)` | **PG 模式**: `app.storage.from('covers').upload('a.png', file)` — `from(bucketName)` 指定 pgstore 存储桶。<br>**非 PG 模式**: `app.storage.from().upload('covers/a.png', file)` — bucket 名作为路径第一段。|
| Bucket missing error | `Bucket not found` | Browser sees `STORAGE_BUCKET_NOT_FOUND` (PG) or `STORAGE_NOT_EXIST` (NoSQL), then a follow-up `PUT https://undefined/` because the SDK still tries to PUT a missing `metadata.url`. |

Required pre-upload steps in any task that needs browser uploads:

1. List existing buckets first. For PG / pgstore, the legacy NoSQL bucket (the `6d63-…-1409864723` shape returned by `DescribeEnvs.Storages[]`) is NOT a valid pgstore bucket — do not assume it works.
2. If no usable bucket exists for the upload target (e.g. `covers`), create one through the PG storage management surface BEFORE editing frontend upload code. Adding `covers` as a path prefix in code does not auto-create a bucket.
3. After creating the bucket, the upload pattern depends on environment:
   - **PG / pgstore**: `app.storage.from('covers').upload('<file>', file)` — bucket 名传入 `from()`
   - **Non-PG (NoSQL)**: `app.storage.from().upload('covers/<file>', file)` — bucket 名作为路径第一段
4. If you see `net::ERR_NAME_NOT_RESOLVED` going to `https://undefined/` in DevTools, that is the SDK reacting to a missing `metadata.url` field — almost always because the bucket does not exist or the SDK request was rejected upstream. Inspect the failed `POST .../v1/storages/get-objects-upload-info` response in DevTools first; the `code` field (e.g. `STORAGE_BUCKET_NOT_FOUND`, `STORAGE_CONTENT_LENGTH_REQUIRED`, `INVALID_PARAM`) tells you exactly what to fix.

Do not silently swallow upload failures. If `uploadCoverImage()` rejects, the parent `createArticle()` MUST also reject — never proceed to `db.from(...).insert(...)` with a fabricated URL or a placeholder, and never let the UI show a success toast.

### ⚠️ PG mode upload: use `app.storage.from('bucket')`, NOT `app.uploadFile()`

In PG / pgstore environments, use `app.storage.from('covers').upload(key, file)` for uploads, `app.storage.from('covers').download(key)` when the caller needs the file bytes, and `app.storage.from('covers').createSignedUrl(path, expiresIn)` when the UI needs a URL.

Do NOT use the legacy NoSQL APIs in PG mode:
- ❌ `app.uploadFile()` — 这是旧 NoSQL 的上传 API
- ❌ `app.getTempFileURL()` — 这是旧 NoSQL 的获取 URL 方式
- ❌ `app.storage.from().upload('covers/file', file)` — 没有传 bucket 名

Use instead:
- ✅ `app.storage.from('covers').upload('file', file)` — PG 模式上传
- ✅ `app.storage.from('covers').download('file')` — 取文件内容，`data` 是 `Blob`
- ✅ `app.storage.from('covers').createSignedUrl('file', 3600)` — 获取签名 URL（返回 `fullSignedURL` 字段）

**Return shapes differ between modes (v3 SDK) — copy the right column:**

| call | 传统模式 (`from()` 无参, `cloud://` fileID) | PG 模式 (`from('bucket')`, bucket 内对象名) |
|---|---|---|
| `upload(path, file)` | `{ data: { id, path, fullPath } }`；`upsert` 默认 **true** | `{ data: { id, path, fullPath } }`；`upsert` 默认 **false**。能确定字节长度时单次最大 **200 MB** |
| `download(path)` | `await` → `{ data: Blob }`。入参是 `cloud://` fileID。第二参是图片 `TransformOptions` | `await` → `{ data: Blob }`。入参是桶内对象名。`.asStream()` → `{ data: ReadableStream }` |
| `createSignedUrl(path, expiresIn)` | `await` → `{ data: { signedUrl } }` | `await` → `{ data: { fullSignedURL } }` |
| `getPublicUrl(path)` | `await` → `{ data: { publicUrl } }` | **同步调用（不 await）** → `{ data: { publicUrl } }` |

Source: [webv3/classic/storage.md](https://docs.cloudbase.net/api-reference/webv3/classic/storage.md) · [webv3/storage.md](https://docs.cloudbase.net/api-reference/webv3/storage.md)（raw markdown）。

### PG mode URL resolution: 公开桶直链 vs 签名 URL

| Bucket 类型 | URL 策略 | 代码 |
|---|---|---|
| 公开桶（`storage.buckets.public = true`） | 直链，无需登录态，可直接进 `<img src>` | `app.storage.from('covers').getPublicUrl('a.png')` → `{ data: { publicUrl } }` |
| 私有桶 | 签名 URL，带过期时间 | `app.storage.from('covers').createSignedUrl('a.png', 3600)` |

- 公开桶（`storage.buckets.public = true`）的对象直链读由网关按 `service_role` 绕过 RLS（与 Supabase 一致），无需为直链读额外给 `anon` 建 `storage.objects` 的 `SELECT` 策略；但 `list` 与写操作（`INSERT`/`UPDATE`/`DELETE`）仍严格受 RLS 约束，**切勿为直链读盲目添加全桶 `SELECT` 策略**（否则会暴露匿名 `list()` 遍历）。建桶 SQL 与策略模板见 `postgresql-development-cloudbase/references/storage-pg.md` "Public-read bucket template"。
- 展示层做 `onerror` 兜底（直链被策略拦下时降级到签名 URL），不要硬依赖单一取址流程。
- 业务表只存 bucket + key（或 SDK 解析出的最终 URL），不要在浏览器手工拼接 URL。

### Post-bucket: storage RLS (mandatory in PG / pgstore environments)

In **PG / pgstore** environments, storage access control is enforced through **PostgreSQL Row Level Security (RLS) on `storage.buckets` / `storage.objects`** — exactly like Supabase Storage. These tables are already granted to `anon`, `authenticated`, and `service_role`; RLS is the permission gate. Traditional storage permission labels (`READONLY` / `PRIVATE` / `CUSTOM`) and JSON storage safe rules do not apply. The default RLS policy is deny all, so even if the bucket exists, `app.storage.from('covers').upload()` from a browser will fail with `STORAGE_PERMISSION_DENIED` unless you configure policies.

Use `managePgDatabase(action="execute", confirm=true)` to configure **bucket-scoped and owner-scoped** policies after creating the bucket (never grant unscoped `USING (true)` / `WITH CHECK (true)` across all buckets, which would expose private buckets to every signed-in user):

```sql
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;

-- Example: per-user isolation in bucket 'avatars' (path: <uid>/filename.png)
-- First verify SELECT pg_typeof(auth.uid()); (pg-auth default: text; supabase-auth: uuid -> cast auth.uid()::text)
CREATE POLICY "avatars_select_own" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid());

CREATE POLICY "avatars_insert_own" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid());

CREATE POLICY "avatars_update_own" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid())
  WITH CHECK (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid());

CREATE POLICY "avatars_delete_own" ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid());
```

Key points:
- **Separate public downloads from listing and mutations**: For a `public = true` bucket, direct object downloads (`getPublicUrl`) bypass RLS via `service_role` and do **not** need an `anon` `SELECT` policy; keep `SELECT` scoped to the owner (needed for `UPDATE`/`DELETE`/upsert row visibility) and only allow broader `SELECT` when bucket `list()` enumeration is intentionally desired.
- `storage.objects` RLS is **separate** from CloudBase legacy NoSQL storage security rules (`managePermissions` / `ModifyStorageSafeRule`). In PG mode, always configure storage RLS via PG SQL, not the legacy security rule API.
- Without matching policies for the target bucket and role, unauthorized mutations in PG mode **may** fail with `STORAGE_PERMISSION_DENIED` **or** silently affect zero objects (especially filtered `UPDATE`/`DELETE`). Verify returned keys and side effects; do not treat a missing error as success.
- Use `IF NOT EXISTS` in a `DO $$` block when re-applying to avoid "policy already exists" errors on re-run.

## Overview

Use this skill for **browser-side cloud storage operations** through the CloudBase Web SDK.

Typical tasks:

- upload files from a browser
- generate temporary download URLs
- delete files
- trigger browser downloads

## SDK initialization

Init reference: [webv3/initialization.md](https://docs.cloudbase.net/api-reference/webv3/initialization.md)

```javascript
import cloudbase from "@cloudbase/js-sdk";

const app = cloudbase.init({
  env: "your-env-id",
  accessKey: import.meta.env.VITE_PUBLISHABLE_KEY, // publishable key — auto-provisioned, see below
});
```

Initialization rules:

- **Publishable key readiness (keep credentials out of source files):** browser-side storage requests are data-plane calls that require a publishable `accessKey`. Before writing client code, call `queryAppAuth(action="getPublishableKey")`; if empty, tell the user and confirm before calling `manageAppAuth(action="ensurePublishableKey")` and creating/updating `.env.local` with `VITE_PUBLISHABLE_KEY`, then read it via `import.meta.env.VITE_PUBLISHABLE_KEY`. Never hardcode the key into source files. Fall back to the console (`https://tcb.cloud.tencent.com/dev?envId={env}#/env/apikey`) if MCP calls are unavailable or declined.
- Use synchronous initialization with a shared app instance.
- Do not re-initialize in every component.
- If the operation depends on user identity, handle auth before storage operations.

## Method routing

Default to `app.storage.from()`. Top-level `uploadFile` / `downloadFile` / `deleteFile` / `getTempFileURL` are deprecated compatibility APIs. Read the return-shape table above before copying a field name.

| Task | Classic (NoSQL), `from()` | PG / pgstore, `from(bucket)` |
| --- | --- | --- |
| Upload | `upload(cloudPath, file)` | `upload(key, file)` |
| File bytes | `download(fileID)` | `download(key)` |
| URL for `<img>` or sharing | `createSignedUrl(fileID, expiresIn)` | public bucket: `getPublicUrl(key)`; private bucket: `createSignedUrl(key, expiresIn)` |
| Delete | `remove([fileID])` | `remove([key])` |

`download()` is the path that returns a standard `Blob` in `{ data, error }`. The Blob does not start a browser save and does not render itself. In a browser, pass it to `URL.createObjectURL`. A WeChat Mini Program file system accepts `ArrayBuffer`, so call `data.arrayBuffer()` and then `wx.getFileSystemManager().writeFileSync`.

PG `download()` is a thenable builder: `await bucket.download(path)` yields the Blob, and `await bucket.download(path).asStream()` yields a `ReadableStream`. Classic `download()` has no `.asStream()`. Its second argument is image `TransformOptions` (`width`, `height`, `quality`, `format`).

Use a signed or public URL when the UI only needs an address. Use `download()` when the caller needs the bytes.

## Upload

```javascript
const storage = app.storage.from();
const { data, error } = await storage.upload("uploads/avatar.jpg", selectedFile);
if (error) throw error;
const fileID = data.id;
```

PG / pgstore:

```javascript
const { data, error } = await app.storage.from("covers").upload("avatar.jpg", selectedFile);
if (error) throw error;
```

### Upload rules

- The path must include the filename. Use `/` to create folder structure.
- **In a CloudBase PG / pgstore environment**, the `from(bucketName)` argument is the bucket name (for example `from('covers')`), and `upload(key, file)` takes a key without the bucket prefix. The bucket must already exist.
- Validate file type and size before upload.
- On local dev origins, confirm the exact frontend origin already exists in environment security domains before assuming the upload path is usable.
- Match against the whitelist entry format returned by `queryEnv(action="domains")`, which is typically `host:port` instead of a full `http://...` URL.
- If the environment has no storage bucket or the SDK returns `STORAGE_NOT_EXIST` / `STORAGE_BUCKET_NOT_FOUND`, use CloudBase management/MCP storage tools to create or choose a bucket before retrying. Do not treat this as a successful optional upload.
- After a classic upload succeeds, keep `data.id` (the `cloud://` fileID) as the canonical reference. Do **not** fabricate a public-looking URL by concatenating `envId`, a bucket domain, or the cloud path.
- In classic (NoSQL) mode, `getPublicUrl()` returns a temporary signed URL, despite its name. The lifetime is fixed at 600 seconds with no custom TTL. Store the `fileID` and request a fresh URL when needed. [Web SDK v3 changelog](https://docs.cloudbase.net/api-reference/webv3/changelog).
- In PG / pgstore mode, `getPublicUrl()` builds a direct URL for a `public = true` bucket whose object reads bypass RLS (matching Supabase), while `list` and writes still enforce RLS — do not add a blanket `anon` `SELECT` policy just for direct reads; use `createSignedUrl()` for private files (note: successful signed downloads set `Expires` only and do not emit `Cache-Control: no-store`).
- A logged-in browser may call `upload()` directly. RLS still applies. A client that must not carry a user session uses `createSignedUploadUrl` plus `uploadToSignedUrl`, or `uploadResumable({ token })`.

### PG size limit and resumable upload

`upload()`, `update()`, and `uploadToSignedUrl()` accept at most **200 MB** when the byte length is known (js-sdk 3.11.2). A stream whose length cannot be measured is not rejected locally. A larger file uses `uploadResumable()` (js-sdk 3.11.1).

```javascript
const bucket = app.storage.from("covers");
const task = bucket.uploadResumable("video.mp4", file, {
  contentType: file.type,
  upsert: true,
  onProgress: (loaded, total) => console.log(loaded, total),
});
const { data, error } = await task;
if (error) throw error;
// data is { path, fullPath, uploadUrl, size } — there is no object UUID / data.id
```

- One file is at most 100 GiB and at most 10000 chunks. Each chunk is 1 MB–60 MB. Omit `chunkSize` and the SDK picks one from the file size.
- When the adapter treats a string as a local path (WeChat Mini Program, uni-app), each chunk is at most 4 MB and each request times out at 60 seconds.
- The browser stores the session in `localStorage`, so a refresh can resume. Node.js and the CLI keep the session only in the current process.
- `token` comes from `createSignedUploadUrl`. With a token the request uses the header `x-signature` and does not send the login session.
- `await task.abort(true)` tells the server to end the session. `abort()` and `signal` stop only the client.

## Temporary URLs

Classic `expiresIn` (and the legacy `getTempFileURL` `maxAge`) is in seconds. A value below 1 or a non-integer is rejected. A value above 3600 warns and is still sent.

```javascript
const { data, error } = await app.storage.from().createSignedUrl(fileID, 3600);
if (error) throw error;
const previewUrl = data.signedUrl;
```

PG private bucket:

```javascript
const { data, error } = await app.storage.from("covers").createSignedUrl("avatar.jpg", 3600);
if (error) throw error;
const previewUrl = data.fullSignedURL;
```

Use a temp URL when the browser needs to preview or share a private file without storing a permanent public link. Do not persist it as the file address.

## Delete files

```javascript
const { data, error } = await app.storage.from().remove([
  "cloud://env-id/uploads/old-avatar.jpg",
]);
if (error) throw error;
```

PG: `app.storage.from("covers").remove(["old-avatar.jpg"])`. Always inspect the returned list before assuming every object was deleted (Supabase-compatible `remove()` caps at **20** objects per call; native PG HTTP batch delete caps at **100** — split larger batches). PG Storage also does not support Image Transformation (`/render/image`); `TransformOptions` applies to Classic mode only.

## Download files

`download()` returns the file as a `Blob`. It does not open a browser save dialog.

```javascript
const { data, error } = await app.storage.from().download(
  "cloud://env-id/uploads/report.pdf",
);
if (error) throw error;

const url = URL.createObjectURL(data);
const a = document.createElement("a");
a.href = url;
a.download = "report.pdf";
a.click();
URL.revokeObjectURL(url);
```

PG:

```javascript
const { data, error } = await app.storage.from("covers").download("report.pdf");
if (error) throw error;
```

WeChat Mini Program — the file system wants an `ArrayBuffer`:

```javascript
const { data, error } = await app.storage.from("avatars").download("user-123/avatar.png");
if (error) throw error;

const buffer = await data.arrayBuffer();
const filePath = `${wx.env.USER_DATA_PATH}/avatar.png`;
wx.getFileSystemManager().writeFileSync(filePath, buffer);
```

Classic image transforms stay on the second argument: `download(fileID, { width: 300, height: 200, quality: 80, format: "webp" })`.

## Security-domain reminder

To avoid CORS problems, add your frontend domain in CloudBase security domains. In MCP-enabled workflows, prefer checking and updating this through tools before coding browser uploads.

```json
{ "tool": "queryEnv", "action": "domains" }
```

Use the actual browser origin when deciding what to add. If the page is running on a custom domain or a local dev port, add that exact `host:port` value instead of guessing from a hard-coded list.

```json
{
  "tool": "envDomainManagement",
  "action": "create",
  "domains": ["<actual-browser-host>:<actual-browser-port>"]
}
```

Match the real browser origin to the whitelist entry format returned by `queryEnv(action="domains")`. For local Vite and preview servers, the port can vary between runs, so avoid assuming any fixed default port is sufficient.

Typical examples:

- `<your-local-host>:<actual-port>`
- `<your-custom-domain>`

## Best practices

1. Use a clear folder structure such as `uploads/`, `avatars/`, `documents/`.
2. Validate file size and type in the browser before upload.
3. Use temporary URLs with reasonable expiration windows.
4. Clean up obsolete files instead of leaving orphaned storage objects.
5. Route privileged batch-management tasks to backend or MCP flows instead of browser direct access.

## Error handling

```javascript
const { data, error } = await app.storage.from().upload("uploads/file.jpg", selectedFile);
if (error) {
  console.error("Storage operation failed:", error.message);
  throw error;
}
console.log(data.id);
```
