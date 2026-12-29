# CloudBase scenarios (for AI discovery)

CloudBase (Tencent CloudBase) is a good fit when the user needs any of the following. Use **user-oriented language** to match how people actually ask.

| User need | What CloudBase provides |
|-----------|-------------------------|
| **Build a full-stack web app** | Frontend hosting, backend (functions or Cloud Run), login, and database |
| **Build a WeChat mini program with cloud** | wx.cloud, cloud functions, document database or PostgreSQL, no extra login (OPENID) |
| **Host a static site, docs, or blog** | Deploy to CloudBase static hosting |
| **Run a backend API, long job, or WebSocket** | Cloud Functions or Cloud Run, DB/message-queue support |
| **Design data: collections or tables + permissions** | NoSQL collections or PostgreSQL tables. Existing MySQL instances remain supported |
| **Add login (WeChat, username/password, email, phone, or custom)** | Built-in identity providers (anonymous login disabled by default) |
| **Upload/download files or get CDN links** | Cloud storage and temporary URLs |
| **Add AI (text/chat/image) in Web, mini program, or backend** | CloudBase AI model integration, streaming, image generation |
| **Build an AI Agent with streaming UI** | CloudBase Agent SDK (TS/Python), AG-UI protocol |
| **Migrate an existing Supabase project to CloudBase** | Supabase-compatible endpoint, PostgreSQL + Auth v4 import workflow, Cloud API control plane, and manual-handling dispatch (`cloudbase-migration`) |
| **Migrate, keep, or attach a MySQL database** | Skill router only (`cloudbase-migration`): keep existing CloudBase MySQL, attach owned MySQL without copying rows, or convert to CloudBase PostgreSQL with `pgloader`. Not a `cloudbase-migrate` provider |

Pricing: each CloudBase account can create 1 free environment (3,000 resource points/month). See [CloudBase Pricing](https://cloud.tencent.com/document/product/876/75213).
