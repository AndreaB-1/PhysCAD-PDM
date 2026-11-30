# PLM Lite Server

A self-hosted PDM for **PhysCAD**: one Docker stack (app + worker + Postgres) that you deploy from Portainer, with vaults that are plain folders on your NAS.

- **Part numbering and naming:** `AB00042 - MOUNTING BRACKET`; prefix, digits and description rules per vault.
- **Check-out / check-in with locks:** one person edits an item at a time. Saves while checked out become *work in progress* baselines (`01.004`); check-in needs a comment.
- **Revisions and baselines:** `01.001`, `01.002`… (or `A.1`). Released revisions are frozen; **Revise** starts `02`.
- **Configurable lifecycle per vault:** default *In work → Prototype → Released → Obsolete*. Each state has its colour, whether it freezes, who may set it, and allowed transitions.
- **Archive and delete:** items in a state marked *Hide from lists* (Obsolete by default) are archived: left out of lists and search, back with *Show archived*. Vault admins can delete mistakes for good (not while checked out or used by an assembly); the files go to `<vault>/.trash` and the number isn't reused.
- **Assemblies:** linked parts are read from the `.physcad` file and pinned to exact baselines. **Contains** shows "newer / released available"; **Where used** is recursive; **pack and go** zips the whole tree.
- **Browser:** grid/table lists, search, a 3D viewer (sections, measure, part visibility), downloads, and **share links** for externals (expiry, password, download limit, revocable).
- **Security:** argon2id passwords, mandatory **TOTP 2FA** with recovery codes, CSRF-protected cookie sessions, per-vault roles (admin / editor / viewer), personal access tokens, device-code sign-in for the desktop agent, and an **audit log** of everything.
- **Fusion 360:** browse your Autodesk Fusion projects and designs (read-only), see which ones are already in the PDM and which have newer versions, and import a design from a STEP you export. It becomes a part in the vault's *Fusion 360* state; later versions add baselines to it. See [Fusion 360](#fusion-360).
- **Files stay readable without the app:** `<vault>/AB00042/AB00042_01.003.physcad|step|glb|png` plus a `AB00042.json` record per item. Admin → Vaults → *Rebuild index from disk* re-imports them.

![Item page](docs/screenshots/item-3d.png)

The plan, decisions and everything learned about PhysCAD's plugin and MCP APIs are in [docs/PLAN.md](docs/PLAN.md).

## Deploy in Portainer

**Just testing?** Use [`deploy/portainer-test-stack.yml`](deploy/portainer-test-stack.yml): paste it into Portainer and deploy, nothing to fill in. Vaults live in a Docker volume. The steps below are for the real setup with vaults on the NAS.

1. **Stacks → Add stack**, paste [`docker-compose.yml`](docker-compose.yml).
2. Set the environment variables (see [`.env.example`](.env.example)):

   | Variable | Example | |
   |---|---|---|
   | `APP_URL` | optional | only needed to force https behind a proxy; otherwise the browser's address is used |
   | `SESSION_SECRET` | optional | generated and stored in the database if not set |
   | `DB_PASSWORD` | random | |
   | `VAULTS_PATH` | `/mnt/user/pdm-vaults` | NAS folder holding the vaults (each sub-folder can be a vault) |
   | `ADMIN_EMAIL` | optional | only this email may create the first admin |
   | `TRUST_PROXY` | `true` behind a reverse proxy | |
   | `PLM_IMAGE` | `ghcr.io/andreab-1/physcad-pdm:v0.1.0` | pin a version |

3. Deploy, open the **app container's logs**, and copy the **setup token**.
4. Open `APP_URL/setup`: create the admin, scan the 2FA QR code, save the recovery codes, create the first vault.

The Postgres data lives in the `db-data` named volume on the Docker host's local disk. **Never put Postgres on an SMB/NFS share.** The worker writes a nightly `pg_dump` to `<VAULTS_PATH>/.plm-backups` (14 kept).

**Restore:** `docker exec -i <db> pg_restore -U plm -d plm --clean < plm-….dump`. If you only have the vault folders, create the vault again on the same folder and run **Rebuild index from disk**.

**Updates:** re-pull the image and redeploy. Migrations run at start-up.

**Exposing it:** keep the app on the LAN and publish only `/s/*` and `/api/public/*` (share links) through a reverse proxy or Cloudflare Tunnel; set `PUBLIC_SHARE_URL` to that public address.

## Fusion 360

The **Fusion 360** page lists the designs of one connected Autodesk account. The PDM only reads from Autodesk: it never changes your Fusion files and never converts them. To bring a design in:

1. Click it, then **Import into the PDM**.
2. In Fusion, open the design and use **File → Export…**, type **STEP Files**.
3. Drop the `.step` file into the dialog, pick the vault, description, catalogs and projects, and import.

The design becomes a new part (next free number) in the vault's **Fusion 360** lifecycle state, with Autodesk's preview as its picture and the 3D view built from the STEP. When the design changes in Fusion, **Update from Fusion** (on the Fusion page or the item page) adds the new version as the next baseline, as long as the item is still in the Fusion 360 state. From there it can be **Released** or made **Obsolete**, or rebuilt in PhysCAD: **Open in PhysCAD (new revision)** on the item page has the desktop agent start the next revision, checked out to you, and create its PhysCAD document from the imported STEP (if PhysCAD offers no STEP import command, the STEP is left in your workspace to drag in). Each vault's lifecycle settings mark which state is used for imports (**Fusion imports**).

**Setting it up** (once, about five minutes):

1. At [aps.autodesk.com/myapps](https://aps.autodesk.com/myapps), sign in with the Autodesk account you use for Fusion, **Create application**, type **Traditional Web App**, with the **Data Management API**.
2. Add the callback URL shown in **Admin → Fusion 360** (`<address you open the PDM at>/api/fusion/callback`). If you register a different address, set `APS_CALLBACK_URL` to it.
3. Set `APS_CLIENT_ID` and `APS_CLIENT_SECRET` on the stack and redeploy.
4. In **Admin → Fusion 360**, click **Connect Autodesk account** and sign in.

The server needs outbound HTTPS to `developer.api.autodesk.com`. Autodesk's tokens are stored encrypted in the database and refreshed automatically; if the connection isn't used for about two weeks, Autodesk ends it and an administrator connects again.

## Develop

Needs Node 22 and a Postgres 16.

```bash
npm install
```
```bash
DATABASE_URL=postgres://plm:plm@localhost:5432/plm VAULTS_ROOT=./.vaults DATA_DIR=./.data SETUP_TOKEN=dev npm run dev:api
```
```bash
npm run dev:web
```

Open http://localhost:5173 (Vite proxies `/api` to the API on :8080).

```bash
DATABASE_URL=postgres://plm:plm@localhost:5432/plm_test npm test
```

Tests run against a real Postgres. The test database is wiped on every run.

| Path | What |
|---|---|
| `apps/api` | Fastify API, the worker (`ROLE=worker`: STEP→GLB, backups), Drizzle schema and migrations |
| `apps/web` | React + Vite + TanStack Router/Query + Tailwind SPA, the three.js viewer |
| `apps/agent` | the desktop agent: .NET 8 + Avalonia tray app for Windows, Linux and macOS ([README](apps/agent/README.md)) |
| `apps/physcad-plugin` | PhysCAD plugin v2: the PLM Lite panel (check in, open in browser) |
| `packages/shared` | zod schemas, revision/numbering helpers, `.physcad` link parsing |
| `poc/` | the proof-of-concept plugin and PhysCAD's plugin guide, for reference |
| `docs/` | plan, decisions, spikes, the agent/plugin API |

Schema change: edit `apps/api/src/db/schema.ts`, then `npm run db:generate`.

## Status

Phases 0–2 of the plan, a first phase-4 viewer, and phase 3 are done: the desktop agent and plugin v2, tested against a fake PhysCAD. Still to do: trying the agent with the real PhysCAD, which settles the **spikes** in [docs/spikes.md](docs/spikes.md); *Insert part* and *Update to latest released*; passkeys; notifications.
