# Handover: PhysCAD PDM (PLM Lite)

Written on 1 Dec 2026 at the end of a cloud Claude Code session, for the next session. That one runs **locally on Andrea's Windows PC (DESKTOP-HBBMQN8)**, next to PhysCAD and the desktop agent.

**Why local:** every fix has gone through a GitHub pull request, a merge, a new Docker image and a redeploy in Portainer before Andrea could try it. That's too slow for the number of issues left. For now we work and test on this PC. We'll go back to pushing and deploying once things settle (see [Going back to deploying](#10-going-back-to-deploying)).

**If you are the new session, read this first, then:**
1. Do [section 3](#3-run-everything-locally-windows) to get the server, web app and agent running on this PC.
2. Pick up the open items in [section 8](#8-open-issues-and-next-steps), starting at the top.
3. Ask Andrea before anything that touches the NAS deployment.

---

## 1. Where everything is

| What | Where |
|---|---|
| Code | **https://github.com/AndreaB-1/PhysCAD-PDM**, branch `main`. Everything in the table below is merged into `main` (up to PR #17). This file and `scripts/fake-aps.mjs` arrive on `main` once their pull request is merged; until then they're on branch `claude/dazzling-cannon-r3ul5o`. |
| Deployed app | Portainer on the NAS, stack **`physcad-pdm`**, web app on port **8490** (`ports: "8490:8080"`). It's the test stack (`deploy/portainer-test-stack.yml`): vaults, app data and Postgres live in Docker volumes `vaults`, `app-data` and `db-data`. |
| Docker image | `ghcr.io/andreab-1/physcad-pdm:latest`, built by the **Release image** workflow on every push to `main`. |
| Desktop agent builds | GitHub → **Actions → Agent** → the run for the commit → *Artifacts* (`agent-windows-…`, kept 30 days). A `v*` tag also attaches them to a GitHub Release. |
| PhysCAD plugin | `apps/physcad-plugin` (packaged as `plm-lite.physcadplugin` by the Agent workflow). Unchanged in recent work. |
| Autodesk (Fusion 360) app | Registered by Andrea at aps.autodesk.com/myapps: a *Traditional Web App* with the Data Management API. Client ID and secret are set as stack variables `APS_CLIENT_ID` / `APS_CLIENT_SECRET`, never in the repo. |

**Pull requests so far** (all merged):

| PR | What |
|---|---|
| #1–#8 | Earlier sessions: server, web app, 3D viewer, Docker stack, desktop agent and PhysCAD plugin, catalogs and projects, agent fixes |
| #9 | Fusion 360 integration: browse designs, import from a STEP the user exports, a "Fusion 360" lifecycle state |
| #10 | Open Fusion imports in PhysCAD as a new revision: the agent imports the STEP into a new document. Also an admin "raw Autodesk data" view |
| #11, #12 | Build the "Open in Fusion" link ourselves: Fusion team hubs send no `webView` link |
| #13 | Open in PhysCAD: don't ask for a baseline that has no PhysCAD file |
| #14 | Baseline labels: WIP / Save / Intermediate / Checked in |
| #15 | Archive items in hidden states; vault admins can delete items |
| #16 | Agent: picture first, wait while PhysCAD is busy, retry once |
| #17 | Agent: warn when exports are skipped, wait for imported geometry, no second tab when opening a new part |

---

## 2. How the system fits together

```
Browser ── http ──► API server (Fastify, apps/api) ── Postgres
   │                     │  └─ worker (pg-boss, same image, ROLE=worker/all): STEP→GLB, nightly pg_dump
   │                     └─ vault folders on disk: <vault>/<NUMBER>/<NUMBER>_<rev>.<seq>.<ext> + <NUMBER>.json
   │                     └─ Autodesk APS (read-only, OAuth 3-legged), only for the Fusion 360 pages
   │
   └─ plmlite://open|checkout?server=…&item=…[&baseline=…]
          ▼
Desktop agent (.NET 8 + Avalonia tray app, apps/agent) ── MCP over http://127.0.0.1:47173/mcp ──► PhysCAD
   workspace "PLM Workspace": working copies, .plm/agent.log, .plm/state.json, .plm/requests/ (plugin ↔ agent)
```

- **`apps/api`**: REST API under `/api`, Drizzle ORM with migrations in `apps/api/drizzle`, which run at start-up. Main code:
  - `src/lib/pdm.ts`: items, revisions, baselines, lifecycle, Fusion import, delete;
  - `src/lib/fusion.ts`: the Autodesk client;
  - `src/routes/*`.
- **`apps/web`**: React + Vite + TanStack Router/Query + Tailwind. Pages in `src/pages`: `Items`, `Item`, `Fusion`, `Admin`, `Collections`, `Shares`…
- **`apps/agent`**:
  - `src/PlmAgent.Core`: no UI. `AgentService` (open, checkout, saves, check-in), `McpClient` + `PhysCad` (MCP tools), `ApiClient`, `Workspace`;
  - `src/PlmAgent`: tray app and CLI;
  - tests: `tests/PlmAgent.Tests`, with a `FakePhysCad` MCP server.
- **`packages/shared`**: zod schemas and naming rules shared by the API and the web app.
- **Docs:** `docs/PLAN.md` (plan, plus what was learned about PhysCAD's plugin and MCP APIs), `docs/decisions.md`, `docs/agent-api.md`, `docs/spikes.md`, `apps/agent/README.md`.

**Core rules:**
- **Baselines:**
  - every save while checked out uploads a baseline `NN.SSS`, which is frozen once saved;
  - "WIP" in the data only means "not checked in";
  - Check in confirms the newest save; Cancel check-out discards that check-out's saves (their files go to `.trash`);
  - Revise starts the next revision `NN+1.001`.
- **Lifecycle per vault:** In work → Prototype → Released → Obsolete, plus **Fusion 360**.
  - Fusion 360 is the state imports start in: frozen, can go to Released or Obsolete.
  - Each state has flags: *freezes revision*, *counts as released*, *Fusion imports* (one per vault), *Hide from lists* (Obsolete has it: archived).
- **Assembly "uses":** read by the server from the `.physcad` JSON. Each `features[]` entry of `type:"import"` has `fileName: "AB00015_02.001.physcad"`, and the pinned baseline is parsed from that **file name**. See open item 2.

---

## 3. Run everything locally (Windows)

### 3.1 Install once
In PowerShell:
```powershell
winget install Git.Git
```
```powershell
winget install OpenJS.NodeJS.LTS
```
```powershell
winget install Microsoft.DotNet.SDK.8
```
```powershell
winget install Docker.DockerDesktop
```
- **Node:** the repo needs Node **22 or later** (`"engines": { "node": ">=22" }`). Check with `node -v`.
- **Docker Desktop:** start it once after installing; it's only used for Postgres.

### 3.2 Get the code
In the project folder (Git asks you to sign in to GitHub the first time if the repository is private):
```powershell
git clone https://github.com/AndreaB-1/PhysCAD-PDM.git
```
```powershell
cd PhysCAD-PDM
```
```powershell
npm install
```

### 3.3 Database (Postgres 16 in Docker)
```powershell
docker run -d --name plm-db --restart unless-stopped -e POSTGRES_USER=plm -e POSTGRES_PASSWORD=plm -e POSTGRES_DB=plm -p 5432:5432 -v plm-db-data:/var/lib/postgresql/data postgres:16-alpine
```
For the API tests, a second, throw-away database:
```powershell
docker exec plm-db psql -U plm -c "create database plm_test"
```

### 3.4 API server and worker (terminal 1)
`ROLE=all` runs the worker in the same process: it converts uploaded STEP files to GLB for the 3D view. `.local/` is git-ignored.
```powershell
$env:DATABASE_URL = "postgres://plm:plm@localhost:5432/plm"
$env:VAULTS_ROOT  = "$PWD\.local\vaults"
$env:DATA_DIR     = "$PWD\.local\data"
$env:SETUP_TOKEN  = "dev"
$env:ROLE         = "all"
$env:APS_CLIENT_ID     = "<from the Autodesk app>"
$env:APS_CLIENT_SECRET = "<from the Autodesk app>"
$env:APS_CALLBACK_URL  = "http://localhost:5173/api/fusion/callback"
npm run dev:api
```
- It restarts on code changes. Migrations run at start-up.
- On first start, go to http://localhost:5173/setup with setup token `dev`.
- The nightly backup job calls `pg_dump`, which isn't installed on Windows. It just fails quietly overnight; ignore it locally.
- **Autodesk:** add `http://localhost:5173/api/fusion/callback` to the Autodesk app's callback URLs, keeping the NAS one. Then use Admin → Fusion 360 → Connect.
- **Without Autodesk:** `node scripts/fake-aps.mjs`, then start the API with `APS_BASE_URL=http://127.0.0.1:4555` and any client ID and secret. It serves a hub, three projects, a few designs with versions and coloured previews, and signs in at once.

### 3.5 Web app (terminal 2)
```powershell
npm run dev:web
```
- Open **http://localhost:5173**. Vite sends `/api` to the API on port 8080 and keeps the `Host` header, so links (share links, `plmlite://…server=`) use `http://localhost:5173`.
- Changes show up instantly.

### 3.6 Desktop agent (terminal 3)
1. **Quit the installed tray agent first.** Only one agent can run at a time: they share the local port `127.0.0.1:47180`.
2. Use a separate agent home, so the NAS sign-in isn't overwritten:
```powershell
$env:PLM_AGENT_HOME = "$PWD\.local\agent-home"
dotnet run --project apps\agent\src\PlmAgent
```
3. Sign in to **`http://localhost:5173`**, and pick a separate workspace, e.g. `C:\Users\<you>\PLM Workspace (dev)`.
4. **Signing in registers `plmlite://` links to this dev agent.** To go back to the NAS: quit the dev agent, start the installed agent and sign in there again. That re-registers the links to it.
5. Command-line helpers, useful to see errors:
```powershell
dotnet run --project apps\agent\src\PlmAgent -- cli status
```
```powershell
dotnet run --project apps\agent\src\PlmAgent -- cli open "plmlite://open?server=http%3A%2F%2Flocalhost%3A5173&item=<id>"
```

### 3.7 PhysCAD
- **Preferences → AI (MCP)** must be on. The port is 47173 by default, or `mcpPort` in `%APPDATA%\PhysCAD\physcad-settings.json`.
- The PhysCAD plugin (optional) must use the same workspace folder as the agent: run *PLM Lite: choose workspace folder*.

### 3.8 Real data, optional
To work on a copy of the NAS data, run these in Portainer's console or over SSH on the NAS.
1. Make a database dump:
```bash
docker exec <db container> pg_dump -U plm -Fc plm > plm.dump
```
2. Restore it locally, into a fresh `plm` database, **before** first starting the local API:
```powershell
docker cp plm.dump plm-db:/plm.dump
```
```powershell
docker exec plm-db pg_restore -U plm -d plm --clean --if-exists /plm.dump
```
3. Copy the vault files: copy the `vaults` volume's folder for the vault (e.g. `main`) into `.local\vaults\`.

Then sign in with the NAS accounts. 2FA codes keep working only if the secret is the same; the test stack doesn't set `SESSION_SECRET`, so it was generated and stored in the database, which the dump carries.

---

## 4. Tests

```powershell
$env:DATABASE_URL = "postgres://plm:plm@localhost:5432/plm_test"
npm test
```
- **API tests:** 55 at the time of writing.
- **What the test files cover:**
  - `workflow.test.ts`: core loop;
  - `collections.test.ts`: catalogs and projects;
  - `fusion.test.ts`: Fusion with a fake APS server inside the test;
  - `archive.test.ts`: archive and delete;
  - `step.test.ts`: STEP to GLB conversion.
- **Typecheck:**
```powershell
npm run typecheck
```
- **Agent tests:** 26 at the time of writing; they need Git Bash. The script starts a real API (`apps/api/test/agent-it-server.ts`) on a throw-away database `plm_agent_it`, then runs the unit tests and the full integration loop against `FakePhysCad`.
```bash
docker exec plm-db psql -U plm -c "create database plm_agent_it"
DATABASE_URL=postgres://plm:plm@localhost:5432/plm_agent_it apps/agent/tests/run-integration.sh
```

- **The fake is only a stand-in.** Behaviour of the real PhysCAD must be checked on this PC: that's the point of working locally.
- **Browser checks:** Playwright drove the UI during development. On this PC you can watch the app yourself instead: screenshots, or computer use from the Claude app.

---

## 5. Logs: where to look

| What | Where |
|---|---|
| API and worker | The `npm run dev:api` terminal: one line per request (`METHOD /api/… status time user`), plus errors with stack traces. On the NAS: the app container's logs in Portainer. |
| Desktop agent | `<workspace>\.plm\agent.log` (rotates at 1 MB to `agent.log.old`): export failures, imports, skipped exports with PhysCAD's `document_get` answer. Notifications show as tray toasts. `cli` commands print errors to the console. |
| Agent settings and sign-in | `%APPDATA%\PLMLite` (or `PLM_AGENT_HOME`). What's checked out on this PC: `<workspace>\.plm\state.json`. |
| Audit log | Web app → Admin → Audit log: every sign-in, check-out/in, state change, download, import (`fusion.*`), delete (`item.deleted`). |
| Autodesk raw data | As an admin, in a Fusion design's dialog: the "raw Autodesk data" link (`GET /api/fusion/raw?project=…&item=…`). |
| Files | `<VAULTS_ROOT>\<vault>\<NUMBER>\` holds every baseline's files and `<NUMBER>.json`. Deleted and cancelled files are in `<vault>\.trash\`. |

---

## 6. What the Fusion 360 integration does

- **Admin → Fusion 360:** setup steps and the callback URL to register, plus connect and disconnect. One Autodesk account is shared by the whole server; its tokens are stored encrypted with the server secret and refreshed automatically. Autodesk ends the connection after about two weeks without use.
- **Fusion 360 page (sidebar):**
  - hubs → projects → folders, with Autodesk's previews (cached in `DATA_DIR/fusion-thumbs`);
  - each design's status: *Not imported* / item number / *vN → vM* when Fusion has a newer version.
- **Import:**
  1. pick a version;
  2. export STEP from Fusion yourself (no automatic conversion: a decision Andrea made);
  3. drop the file in;
  4. choose the vault, description (cleaned to the vault's rules), comment, and catalogs/projects.

  The result is a new item in the **Fusion 360** state, baseline `01.001`, with the STEP and Autodesk's preview as the picture; the worker makes the GLB.
- **Update from Fusion** (Fusion page or item page): adds the next baseline, as long as the item is still in the Fusion 360 state.
- **Open in Fusion:** Fusion team hubs send no `links.webView`. We build the address `https://<team>.autodesk360.com/g/projects/<project number>/data/<base64url folder id>/<base64url lineage id>/viewer`; the team and project number come from the project id, `"a." + base64("business:<team>#<number>")`. This was checked against a real design page.
- **Open in PhysCAD (new revision):** on an item that has only a STEP. The agent revises it (`02`, In work, checked out), creates the PhysCAD document, imports the STEP with PhysCAD's `file_import` tool (confirmed on the real PhysCAD), waits until the bodies exist, then saves.

---

## 7. Facts learned (don't rediscover these)

**PhysCAD MCP**
- **`file_import {path}`** exists and imports a STEP into the active document. It **returns before the geometry exists**; exports right after it say "There are no bodies to export". The agent waits by probing with a STEP export to a temp file (`PhysCad.WaitForBodies`).
- `file_exportStep` fails on mesh bodies: "STEP carries solids and surfaces, and these are meshes…". It also fails on an empty document.
- `view_capture` is a screenshot of PhysCAD's **current view**: background, grid, axes and appearances included. The agent asks only for 800×600. Materials and appearances also go into the GLB, which is why some parts look dark in the web viewer (simple lights, no environment map). Andrea said not to worry about that for now.
- **Unconfirmed:** `engine_tasks` with a `busy` field is listed in `docs/PLAN.md` but hasn't been verified. The agent tolerates it missing.
- `tab_list` apparently doesn't identify tabs by file path. That's why "already open" checks now also use `document_get` (the active document).
- `document_get` returns `file`/`path`. **For an assembly it seems to report something other than the saved file** (see open item 1).

**Autodesk APS**
- **Endpoints and scopes:** 3-legged OAuth v2, scopes `data:read viewables:read`. Refresh tokens rotate, so the server serialises refreshes.
- **Response shapes:**
  - folder contents include each item's tip version in `included`;
  - item and version answers on Fusion team hubs have **no `webView` link**;
  - thumbnails come from `relationships.thumbnails.meta.link.href` (Model Derivative, free for existing derivatives).
- **Hubs:** they appear as "Team hub · <name>"; project ids look like `a.<base64>`.

**Deployment**
- **Environment variables:** the stack only passes the variables listed in each service's `environment:` block, and the `APS_*` ones must be on the **`app`** service. This caused the first "not configured" problem.

---

## 8. Open issues and next steps

Highest priority first. Andrea's own words were "there are still way too many issues with this application".

1. **Assembly saves get no picture and no 3D model** (AB00017 "Banco Piastra", 2 linked parts, about 140 bodies).
   - **What we know:** the agent exports the picture, STEP and GLB only when PhysCAD's `document_get` names the saved file. For the assembly it named something else, and before PR #17 the agent skipped the exports silently: no lines in `agent.log`.
   - **Since #17:** there's a Warning toast, and `agent.log` gets the full `document_get` answer.
   - **Next:** open AB00017, save, read that log line, and fix the active-document check for assemblies. Maybe compare by tab or document id, or activate the root component first.
   - **Check also:** whether saving from inside an activated component is the trigger.
2. **Assemblies pin the wrong baseline of their children.**
   - Working copies keep the name of the first baseline of the check-out (`AB00015_02.001.physcad`) for the whole check-out, and the server reads pinned baselines from linked **file names**. So AB00017 pins its children at `02.001` although they were checked in as `02.002`.
   - **Agreed direction ("option 2"):** when an assembly is saved, the agent tells the server which baseline each linked working copy really is (the agent knows `LastBaselineId` per working copy), and the server pins that.
   - The alternative was to name working copies by revision only (`AB00015_02.physcad`); it was turned down for now because it changes file naming.
3. **The working copy's name confuses:** a tab shows `AB00017_02.001` while editing baseline 02.006. That's expected (see item 2), but worth reconsidering together with it.
4. **Earlier Fusion imports have an empty `02.001`:** a save made before the import finished, before PR #17. Harmless: they're "Save"/"Intermediate" baselines, and later saves have the geometry. Andrea can cancel and redo the affected check-outs if needed.
5. **Slow 3D view for big assemblies:** the GLB holds every body. Possible fixes: decimate or merge meshes in the worker, or have PhysCAD export a lighter GLB.
6. **Picture and 3D look, parked by Andrea:**
   - better viewer lighting (an environment map) and a "Plain grey" toggle;
   - agent hides PhysCAD's grid / sets a neutral background just for the snapshot, if PhysCAD has tools for that.
7. **Small leftovers:**
   - Fusion version descriptions aren't exposed by APS, so that column stays empty;
   - search for archived items matches the exact number only;
   - deleting an item doesn't remove its Fusion preview cache files (harmless).

---

## 9. Working with Andrea

- **Communication:** Andrea writes quickly, by dictation: "Fiscat", "FizzCat" and "Fisk" all mean **PhysCAD**. They test by clicking through the real app and send screenshots and log extracts.
- **Explain, then build:** explain the cause in plain words before or along with a fix; say clearly what was and wasn't tested (fake PhysCAD vs. the real one).
- **Pull requests, when back on GitHub:** one per topic. Ask before opening one; they have said yes each time. Say which pieces need updating after a merge: Docker image, desktop agent, PhysCAD plugin.
- **Ask first:** before anything destructive, or anything on the NAS deployment.

---

## 10. Going back to deploying

1. Commit the local work on a branch, push it to GitHub (Andrea mentioned GitLab later, which would mean moving the CI workflows too), and open a pull request into `main`.
2. Merging to `main` builds `ghcr.io/andreab-1/physcad-pdm:latest`. In Portainer: stack `physcad-pdm` → pull and redeploy. Migrations run at start-up.
3. New agent: Actions → Agent → Artifacts. Quit the tray agent, replace `plm-agent.exe`, start it again.
4. Plugin: only if `apps/physcad-plugin` changed. Reinstall `plm-lite.physcadplugin` from Preferences → Plugins.
5. Undo the local overrides: start the installed agent and sign in to `http://<NAS>:8490`, which re-registers the `plmlite://` links.
