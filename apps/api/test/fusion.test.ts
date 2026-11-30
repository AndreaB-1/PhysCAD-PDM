import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, makeApp, signInAdmin } from "./helpers";
import { fusionWebUrl } from "../src/lib/fusion";

// ---------------------------------------------------------------- a fake Autodesk Platform Services

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake png body")]);
const STEP = "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('test'),'2;1');\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";

const HUB = "a.hub1";
// Shaped like a Fusion team project id: "a." + base64("business:<team>#<project number>").
const PROJECT = "a." + Buffer.from("business:myteam1234#20250101000000001").toString("base64");
const ROOT = "urn:adsk.wipprod:fs.folder:co.root";
const SUB = "urn:adsk.wipprod:fs.folder:co.sub";
const DESIGN = "urn:adsk.wipprod:dm.lineage:bracket";
const OTHER = "urn:adsk.wipprod:dm.lineage:manual";
const ver = (n: number) => `urn:adsk.wipprod:fs.file:vf.bracket?version=${n}`;

const aps = {
  base: "",
  tipVersion: 2,
  tokens: { access: "access-1", refresh: "refresh-1", n: 1, expiresIn: 3600 },
  grants: [] as string[],
  /** Like real Fusion team hubs: no links.webView in the answers. */
  noWebView: false,
  calls: [] as string[],
};

function versionJson(n: number) {
  return {
    type: "versions", id: ver(n),
    attributes: { name: "Bracket", displayName: "Bracket", versionNumber: n, lastModifiedTime: `2026-0${n}-01T10:00:00Z`, lastModifiedUserName: "Designer", createTime: `2026-0${n}-01T10:00:00Z`, createUserName: "Designer", fileType: "f3d", extension: { type: "versions:autodesk.fusion360:Design" } },
    relationships: { thumbnails: { meta: { link: { href: `${aps.base}/modelderivative/v2/designdata/${Buffer.from(ver(n)).toString("base64url")}/thumbnail?guid=x` } } } },
    ...(aps.noWebView ? {} : { links: { webView: { href: "https://myteam.autodesk360.com/g/data/bracket" } } }),
  };
}
const designItem = () => ({
  type: "items", id: DESIGN,
  attributes: { displayName: "Bracket", createTime: "2026-01-01T10:00:00Z", createUserName: "Designer", lastModifiedTime: "2026-03-01T10:00:00Z", lastModifiedUserName: "Designer", hidden: false, extension: { type: "items:autodesk.fusion360:Design" } },
  relationships: { tip: { data: { type: "versions", id: ver(aps.tipVersion) } }, parent: { data: { type: "folders", id: ROOT } } },
  ...(aps.noWebView ? {} : { links: { webView: { href: "https://myteam.autodesk360.com/g/data/bracket" } } }),
});

function handler(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url!, aps.base);
  const send = (status: number, body: unknown, type = "application/json") => {
    res.writeHead(status, { "content-type": type });
    res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  if (url.pathname === "/authentication/v2/token") {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const form = new URLSearchParams(raw);
      const basic = Buffer.from("client-id:client-secret").toString("base64");
      if (req.headers.authorization !== `Basic ${basic}`) return send(401, { error: "invalid_client" });
      aps.grants.push(form.get("grant_type")!);
      if (form.get("grant_type") === "authorization_code" && form.get("code") !== "good-code") return send(400, { error: "invalid_grant", error_description: "bad code" });
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") !== aps.tokens.refresh) return send(400, { error: "invalid_grant" });
      aps.tokens.n++;
      aps.tokens.access = `access-${aps.tokens.n}`;
      aps.tokens.refresh = `refresh-${aps.tokens.n}`;
      send(200, { access_token: aps.tokens.access, refresh_token: aps.tokens.refresh, expires_in: aps.tokens.expiresIn, token_type: "Bearer" });
    });
    return;
  }
  if (req.headers.authorization !== `Bearer ${aps.tokens.access}`) return send(401, { developerMessage: "token expired" });
  aps.calls.push(url.pathname + url.search);
  const p = decodeURIComponent(url.pathname);
  if (p === "/project/v1/hubs") return send(200, { data: [{ type: "hubs", id: HUB, attributes: { name: "My Team", region: "US", extension: { type: "hubs:autodesk.core:Hub" } } }] });
  if (p === `/project/v1/hubs/${HUB}/projects`) return send(200, { data: [{ type: "projects", id: PROJECT, attributes: { name: "Robot arm" }, relationships: { rootFolder: { data: { type: "folders", id: ROOT } } } }] });
  if (p === `/data/v1/projects/${PROJECT}/folders/${ROOT}/contents`) {
    // Two pages, to check that the server follows links.next.
    if (url.searchParams.get("page[number]") === "1") {
      return send(200, { data: [{ type: "items", id: OTHER, attributes: { displayName: "manual.pdf", extension: { type: "items:autodesk.core:File" } }, relationships: { tip: { data: { id: "v-other" } } } }], included: [] });
    }
    return send(200, {
      data: [designItem(), { type: "folders", id: SUB, attributes: { name: "Fixtures", displayName: "Fixtures" } }],
      included: [versionJson(aps.tipVersion)],
      links: { next: { href: `${aps.base}/data/v1/projects/${PROJECT}/folders/${encodeURIComponent(ROOT)}/contents?page[number]=1` } },
    });
  }
  if (p === `/data/v1/projects/${PROJECT}/items/${DESIGN}`) return send(200, { data: designItem(), included: [versionJson(aps.tipVersion)] });
  if (p === `/data/v1/projects/${PROJECT}/items/${DESIGN}/versions`) {
    return send(200, { data: Array.from({ length: aps.tipVersion }, (_, i) => versionJson(aps.tipVersion - i)) });
  }
  const vm = p.match(new RegExp(`^/data/v1/projects/${PROJECT}/versions/(.+)$`));
  if (vm) {
    const n = Number(vm[1]!.split("version=")[1]);
    return n >= 1 && n <= aps.tipVersion ? send(200, { data: versionJson(n) }) : send(404, { errors: [{ detail: "no such version" }] });
  }
  if (p.startsWith("/modelderivative/v2/designdata/") && p.endsWith("/thumbnail")) return send(200, PNG, "image/png");
  send(404, { errors: [{ detail: `unknown ${p}` }] });
}

// ---------------------------------------------------------------- tests

let server: http.Server;
let t: Awaited<ReturnType<typeof makeApp>>;
let a: Agent;
let vaultId: string;
let itemId: string;

async function importStep(query: Record<string, string>, fields: Record<string, string>, step: string | Buffer = STEP) {
  const qs = new URLSearchParams({ hub: HUB, project: PROJECT, item: DESIGN, ...query });
  return a.upload(`/api/fusion/import?${qs}`, { ...fields, step }, ["step"]);
}

beforeAll(async () => {
  server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  aps.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.APS_CLIENT_ID = "client-id";
  process.env.APS_CLIENT_SECRET = "client-secret";
  process.env.APS_BASE_URL = aps.base;
  process.env.APS_CALLBACK_URL = "https://pdm.example.com/api/fusion/callback";
  t = await makeApp();
  a = (await signInAdmin(t.app)).a;
  vaultId = (await a.json("POST", "/api/vaults", { name: "Main", folder: "main", prefix: "AB", digits: 5 })).id;
});
afterAll(async () => {
  await t.app.close();
  await t.client.end();
  server.close();
  for (const k of ["APS_CLIENT_ID", "APS_CLIENT_SECRET", "APS_BASE_URL", "APS_CALLBACK_URL"]) delete process.env[k];
});

describe("Fusion web links", () => {
  // "a." + base64("business:myteam1234#20250101000000001"), like a Fusion team project id.
  const project = "a." + Buffer.from("business:myteam1234#20250101000000001").toString("base64");
  it("builds the design's page on Fusion's website from the project, folder and design ids", () => {
    const folder = "urn:adsk.wipprod:fs.folder:co.abcDEF-12_x";
    const item = "urn:adsk.wipprod:dm.lineage:ghiJKL345";
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    expect(fusionWebUrl(project, folder, item)).toBe(`https://myteam1234.autodesk360.com/g/projects/20250101000000001/data/${b64(folder)}/${b64(item)}/viewer`);
    expect(b64(folder) + b64(item)).not.toMatch(/[+/=]/);
  });
  it("gives up on ids it doesn't recognise", () => {
    expect(fusionWebUrl("b.abc", "urn:f", "urn:i")).toBeNull();
    expect(fusionWebUrl("a." + Buffer.from("something else").toString("base64"), "urn:f", "urn:i")).toBeNull();
    expect(fusionWebUrl(project, null, "urn:i")).toBeNull();
  });
});

describe("Fusion 360", () => {
  it("gives new vaults a frozen Fusion 360 state for imports", async () => {
    const v = await a.json("GET", `/api/vaults/${vaultId}`);
    const fusion = v.states.find((s: any) => s.isImport);
    expect(fusion).toMatchObject({ name: "Fusion 360", freezes: true, isInitial: false });
    const names = fusion.transitionsTo.map((id: string) => v.states.find((s: any) => s.id === id).name);
    expect(names).toEqual(["Released", "Obsolete"]);
  });

  it("refuses two import states in one lifecycle", async () => {
    const v = await a.json("GET", `/api/vaults/${vaultId}`);
    const states = v.states.map((s: any) => ({ ...s, isImport: s.isImport || s.name === "Prototype", transitionsTo: [] }));
    const r = await a.req("PUT", `/api/vaults/${vaultId}/lifecycle`, { states });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/Only one state/);
  });

  it("reports that no account is connected yet", async () => {
    const s = await a.json("GET", "/api/fusion/status");
    expect(s).toMatchObject({ configured: true, connected: false, canConnect: true, callbackUrl: "https://pdm.example.com/api/fusion/callback" });
    const r = await a.req("GET", "/api/fusion/hubs");
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("fusion_not_connected");
  });

  it("connects an Autodesk account through OAuth", async () => {
    const r = await a.req("GET", "/api/fusion/connect");
    expect(r.statusCode).toBe(302);
    const loc = new URL(r.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(`${aps.base}/authentication/v2/authorize`);
    expect(loc.searchParams.get("client_id")).toBe("client-id");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://pdm.example.com/api/fusion/callback");
    expect(loc.searchParams.get("scope")).toBe("data:read viewables:read");
    const state = loc.searchParams.get("state")!;

    // A forged state is refused.
    const bad = await a.req("GET", `/api/fusion/callback?code=good-code&state=nope`);
    expect(bad.headers.location).toMatch(/^\/admin\/fusion\?error=/);

    const ok = await a.req("GET", `/api/fusion/callback?code=good-code&state=${encodeURIComponent(state)}`);
    expect(ok.headers.location).toBe("/admin/fusion?connected=1");
    const s = await a.json("GET", "/api/fusion/status");
    expect(s).toMatchObject({ connected: true, connectedBy: "Admin" });

    // Tokens are stored encrypted.
    const [row] = await t.client`select value from settings where key = 'fusion'`;
    expect(JSON.stringify(row!.value)).not.toContain(aps.tokens.access);
  });

  it("browses hubs, projects and folders", async () => {
    expect(await a.json("GET", "/api/fusion/hubs")).toEqual([{ id: HUB, name: "My Team", region: "US", kind: "hubs:autodesk.core:Hub" }]);
    expect(await a.json("GET", `/api/fusion/hubs/${HUB}/projects`)).toEqual([{ id: PROJECT, name: "Robot arm", rootFolderId: ROOT }]);
    const entries = await a.json("GET", `/api/fusion/projects/${PROJECT}/folders/${encodeURIComponent(ROOT)}`);
    expect(entries.map((e: any) => [e.kind, e.name])).toEqual([["folder", "Fixtures"], ["design", "Bracket"], ["file", "manual.pdf"]]);
    expect(entries[1]).toMatchObject({ id: DESIGN, version: 2, versionId: ver(2), modifiedBy: "Designer", link: null, webUrl: "https://myteam.autodesk360.com/g/data/bracket" });
  });

  it("shows administrators Autodesk's raw answer for a design", async () => {
    const raw = await a.json("GET", `/api/fusion/raw?project=${PROJECT}&item=${encodeURIComponent(DESIGN)}`);
    expect(raw.item.data.id).toBe(DESIGN);
    expect(raw.versions.data[0].attributes.versionNumber).toBe(2);
  });

  it("builds the web link when Autodesk sends none", async () => {
    aps.noWebView = true;
    try {
      const b64 = (s: string) => Buffer.from(s).toString("base64url");
      const built = `https://myteam1234.autodesk360.com/g/projects/20250101000000001/data/${b64(ROOT)}/${b64(DESIGN)}/viewer`;
      const d = await a.json("GET", `/api/fusion/projects/${encodeURIComponent(PROJECT)}/items/${encodeURIComponent(DESIGN)}`);
      expect(d.webUrl).toBe(built);
      const entries = await a.json("GET", `/api/fusion/projects/${encodeURIComponent(PROJECT)}/folders/${encodeURIComponent(ROOT)}`);
      expect(entries.find((e: any) => e.id === DESIGN).webUrl).toBe(built);
    } finally { aps.noWebView = false; }
  });

  it("serves and caches a design's preview", async () => {
    const before = aps.calls.length;
    const r = await a.req("GET", `/api/fusion/thumbnail?project=${PROJECT}&version=${encodeURIComponent(ver(2))}`);
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload.equals(PNG)).toBe(true);
    const again = await a.req("GET", `/api/fusion/thumbnail?project=${PROJECT}&version=${encodeURIComponent(ver(2))}`);
    expect(again.statusCode).toBe(200);
    expect(aps.calls.length - before).toBe(2); // version + thumbnail, once
  });

  it("refuses a file that isn't STEP", async () => {
    const r = await importStep({ vault: vaultId }, { version: "2" }, "solid cube\nendsolid\n");
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/isn't a STEP file/);
    expect(await t.client`select count(*)::int as n from items`).toEqual([{ n: 0 }]);
  });

  it("imports a design as a new item in the Fusion 360 state", async () => {
    const r = await importStep({ vault: vaultId }, { version: "2", description: "Bracket", projectName: "Robot arm", folderPath: "Robot arm" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ created: true, item: { number: "AB00001", description: "BRACKET" }, baseline: { label: "01.001" } });
    itemId = body.item.id;

    const d = await a.json("GET", `/api/items/${itemId}`);
    expect(d.revisions[0].state).toMatchObject({ name: "Fusion 360", isImport: true });
    expect(d.revisions[0].frozen).toBe(true);
    expect(d.current.status).toBe("checked_in");
    expect(d.current.comment).toBe("Imported from Fusion 360: Bracket v2");
    expect(d.current.files.map((f: any) => f.kind).sort()).toEqual(["png", "step"]);

    const link = await a.json("GET", `/api/items/${itemId}/fusion`);
    expect(link).toMatchObject({ name: "Bracket", projectName: "Robot arm", lastVersion: 2, latestVersion: 2, updatable: true, liveError: null });
    expect(link.versions).toEqual([expect.objectContaining({ version: 2, label: "01.001", by: "Admin" })]);

    const entries = await a.json("GET", `/api/fusion/projects/${PROJECT}/folders/${encodeURIComponent(ROOT)}`);
    expect(entries.find((e: any) => e.id === DESIGN).link).toMatchObject({ visible: true, number: "AB00001", lastVersion: 2, updatable: true, state: { name: "Fusion 360" } });

    const audit = await a.json("GET", "/api/admin/audit?action=fusion.");
    expect(audit.map((x: any) => x.action)).toContain("fusion.imported");

    // The record on disk carries the link, so it survives a rebuild from disk.
    const rec = JSON.parse(await readFile(path.join(t.vaultsRoot, "main/AB00001/AB00001.json"), "utf8"));
    expect(rec.fusion).toMatchObject({ lineageId: DESIGN, lastVersion: 2 });
  });

  it("can't be checked out: it has no PhysCAD file", async () => {
    const r = await a.req("POST", `/api/items/${itemId}/checkout`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("frozen");
  });

  it("refuses to import the same version twice", async () => {
    const r = await importStep({ vault: vaultId }, { version: "2" });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("version_imported");
  });

  it("adds a newer version to the same item, refreshing an expired token on the way", async () => {
    aps.tipVersion = 3;
    // Make the stored access token stale: the server must refresh it, and use the rotated refresh token.
    await t.client`update settings set value = jsonb_set(value, '{expiresAt}', '0') where key = 'fusion'`;
    const grantsBefore = aps.grants.length;
    const entries = await a.json("GET", `/api/fusion/projects/${PROJECT}/folders/${encodeURIComponent(ROOT)}`);
    expect(aps.grants.slice(grantsBefore)).toEqual(["refresh_token"]);
    expect(entries.find((e: any) => e.id === DESIGN)).toMatchObject({ version: 3, link: { lastVersion: 2 } });

    const r = await importStep({}, { version: "3", comment: "Thicker web" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ created: false, item: { id: itemId }, baseline: { label: "01.002" } });
    const link = await a.json("GET", `/api/items/${itemId}/fusion`);
    expect(link.versions.map((v: any) => [v.version, v.label])).toEqual([[2, "01.001"], [3, "01.002"]]);
    expect(link.lastVersion).toBe(3);
    const d = await a.json("GET", `/api/items/${itemId}`);
    expect(d.current).toMatchObject({ label: "01.002", comment: "Thicker web" });
  });

  it("asks for a reconnect when Autodesk refuses the refresh token", async () => {
    await t.client`update settings set value = jsonb_set(value, '{expiresAt}', '0') where key = 'fusion'`;
    const saved = aps.tokens.refresh;
    aps.tokens.refresh = "rotated-elsewhere";
    const r = await a.req("GET", "/api/fusion/hubs");
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("fusion_reconnect");
    aps.tokens.refresh = saved;
  });

  it("stops updates once the item has moved on from the Fusion 360 state", async () => {
    const d = await a.json("GET", `/api/items/${itemId}`);
    const released = d.states.find((s: any) => s.name === "Released");
    await a.json("POST", `/api/revisions/${d.revisions[0].id}/state`, { stateId: released.id, note: "Good as is" });
    aps.tipVersion = 4;
    const r = await importStep({}, { version: "4" });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("not_import_state");
    const link = await a.json("GET", `/api/items/${itemId}/fusion`);
    expect(link).toMatchObject({ updatable: false, latestVersion: 4, lastVersion: 3 });
    // Revise still works: it starts an In work revision, checked out, ready for a PhysCAD file.
    const revised = await a.json("POST", `/api/items/${itemId}/revise`, {});
    expect(revised.revisions[0]).toMatchObject({ rev: "02", state: { name: "In work" } });
    await a.json("POST", `/api/items/${itemId}/cancel-checkout`, {});
  });

  it("restores the link when the index is rebuilt from disk", async () => {
    await t.client`delete from items where id = ${itemId}`;
    expect(await t.client`select count(*)::int as n from fusion_links`).toEqual([{ n: 0 }]);
    const r = await a.json("POST", `/api/vaults/${vaultId}/rebuild`);
    expect(r.imported).toBe(1);
    const [l] = await t.client`select f.lineage_id, f.last_version, f.versions from fusion_links f join items i on i.id = f.item_id where i.number = 'AB00001'`;
    expect(l).toMatchObject({ lineage_id: DESIGN, last_version: 3 });
    expect((l!.versions as any[]).every((v) => v.baselineId)).toBe(true);
  });

  it("the migration adds a Fusion 360 state to vaults created before this feature", async () => {
    const other = (await a.json("POST", "/api/vaults", { name: "Old", folder: "old", prefix: "OL", digits: 4 })).id;
    await t.client`delete from lifecycle_states where vault_id = ${other} and is_import`;
    const sql = readFileSync(fileURLToPath(new URL("../drizzle/0002_fusion.sql", import.meta.url)), "utf8");
    await t.client.unsafe(sql.split("--> statement-breakpoint").pop()!);
    const v = await a.json("GET", `/api/vaults/${other}`);
    const fusion = v.states.find((s: any) => s.isImport);
    expect(fusion).toMatchObject({ name: "Fusion 360", freezes: true, sort: 4 });
    expect(fusion.transitionsTo.map((id: string) => v.states.find((s: any) => s.id === id).name)).toEqual(["Released", "Obsolete"]);
    // Running it again changes nothing.
    await t.client.unsafe(sql.split("--> statement-breakpoint").pop()!);
    expect(await t.client`select count(*)::int as n from lifecycle_states where is_import`).toEqual([{ n: 2 }]);
  });

  it("only lets editors of the vault import, and hides items from vaults you can't see", async () => {
    const viewer = await a.json("POST", "/api/admin/users", { email: "v@example.com", name: "Viewer", password: "viewer-password-1" });
    await a.json("PUT", "/api/admin/settings", {
      mfaMandatory: false, minPasswordLength: 10,
      shareDefaults: { formats: ["step"], expiresInDays: 14, requirePassword: false, maxExpiryDays: 90 },
    });
    const v = new Agent(t.app);
    expect((await v.req("POST", "/api/auth/login", { email: "v@example.com", password: "viewer-password-1" })).json().next).toBe("done");
    await v.refreshCsrf();

    // No role in the vault: the design shows as imported, without the item's details.
    const entries = await v.json("GET", `/api/fusion/projects/${PROJECT}/folders/${encodeURIComponent(ROOT)}`);
    expect(entries.find((e: any) => e.id === DESIGN).link).toEqual({ visible: false, lastVersion: 3 });

    await a.json("PUT", `/api/vaults/${vaultId}/members/${viewer.id}`, { role: "viewer" });
    const as = (agent: Agent) => agent.upload(`/api/fusion/import?${new URLSearchParams({ hub: HUB, project: PROJECT, item: DESIGN, vault: vaultId })}`, { version: "4", step: STEP }, ["step"]);
    const r = await as(v);
    expect(r.statusCode).toBe(403);
    expect((await v.req("GET", "/api/fusion/connect")).statusCode).toBe(403);
    expect((await v.req("GET", `/api/fusion/raw?project=${PROJECT}&item=${encodeURIComponent(DESIGN)}`)).statusCode).toBe(403);
    expect((await v.req("POST", "/api/fusion/disconnect", {})).statusCode).toBe(403);
    expect((await v.json("GET", "/api/fusion/status")).callbackUrl).toBeNull();
  });

  it("disconnects", async () => {
    await a.json("POST", "/api/fusion/disconnect", {});
    expect(await a.json("GET", "/api/fusion/status")).toMatchObject({ connected: false });
    const [row] = await t.client`select count(*)::int as n from settings where key = 'fusion'`;
    expect(row!.n).toBe(0);
  });
});
