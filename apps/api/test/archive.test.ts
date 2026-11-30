import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, makeApp, physcadDoc, signInAdmin } from "./helpers";

let env: Awaited<ReturnType<typeof makeApp>>;
let admin: Agent;
let vaultId: string;

type Item = { id: string; number: string };
const numbers = (r: { items: { number: string }[] }) => r.items.map((i) => i.number).sort();

/** New item, one checked-in baseline (optionally linking other parts), lock released. */
async function part(description: string, links: string[] = []): Promise<Item> {
  const item = await admin.json("POST", `/api/vaults/${vaultId}/items`, { description, checkout: true });
  const r = await admin.upload(`/api/items/${item.id}/checkin`, { native: physcadDoc(`${item.number} - ${description}`, links), comment: "first" }, ["native"]);
  if (r.statusCode !== 200) throw new Error(r.body);
  return item;
}

async function setState(item: Item, name: string) {
  const d = await admin.json("GET", `/api/items/${item.id}`);
  const to = d.states.find((s: { name: string }) => s.name === name);
  return admin.json("POST", `/api/revisions/${d.revisions[0].id}/state`, { stateId: to.id, note: `to ${name}` });
}

beforeAll(async () => {
  env = await makeApp();
  admin = (await signInAdmin(env.app)).a;
  vaultId = (await admin.json("POST", "/api/vaults", { name: "Main", folder: "main", prefix: "AB", digits: 5 })).id;
});
afterAll(async () => { await env.app.close(); await env.client.end(); });

describe("archiving", () => {
  let old: Item;
  let current: Item;

  it("Obsolete is hidden from lists by default", async () => {
    const v = await admin.json("GET", `/api/vaults/${vaultId}`);
    expect(v.states.filter((s: { hidden: boolean }) => s.hidden).map((s: { name: string }) => s.name)).toEqual(["Obsolete"]);
  });

  it("leaves archived items out of lists and search unless asked for", async () => {
    old = await part("old bracket");
    current = await part("new bracket");
    await setState(old, "Obsolete");

    expect(numbers(await admin.json("GET", `/api/vaults/${vaultId}/items`))).toEqual([current.number]);
    const all = await admin.json("GET", `/api/vaults/${vaultId}/items?archived=1`);
    expect(numbers(all)).toEqual([old.number, current.number]);
    expect(all.items.find((i: Item) => i.id === old.id).archived).toBe(true);
    // Filtering by the Obsolete state shows them without the toggle.
    const obsolete = (await admin.json("GET", `/api/vaults/${vaultId}`)).states.find((s: { name: string }) => s.name === "Obsolete");
    expect(numbers(await admin.json("GET", `/api/vaults/${vaultId}/items?state=${obsolete.id}`))).toEqual([old.number]);

    // Global search: only by its exact number.
    expect((await admin.json("GET", "/api/search?q=bracket")).map((r: Item) => r.number)).toEqual([current.number]);
    expect((await admin.json("GET", `/api/search?q=${old.number.toLowerCase()}`)).map((r: Item) => r.number)).toEqual([old.number]);

    // Its own page still works.
    expect((await admin.json("GET", `/api/items/${old.id}`)).revisions[0].state.name).toBe("Obsolete");
  });

  it("the lifecycle setting decides which states are archived", async () => {
    const v = await admin.json("GET", `/api/vaults/${vaultId}`);
    const byId = new Map(v.states.map((s: { id: string; name: string }) => [s.id, s.name]));
    const states = v.states.map((s: any) => ({ ...s, hidden: s.name === "Released", transitionsTo: s.transitionsTo.map((id: string) => byId.get(id)) }));
    await admin.json("PUT", `/api/vaults/${vaultId}/lifecycle`, { states });
    expect(numbers(await admin.json("GET", `/api/vaults/${vaultId}/items`))).toEqual([old.number, current.number]);
    await admin.json("PUT", `/api/vaults/${vaultId}/lifecycle`, { states: states.map((s: any) => ({ ...s, hidden: s.name === "Obsolete" })) });
    expect(numbers(await admin.json("GET", `/api/vaults/${vaultId}/items`))).toEqual([current.number]);
  });

  it("the migration archives Obsolete in existing vaults", async () => {
    await env.client`update lifecycle_states set hidden = false where name = 'Obsolete'`;
    const sql = readFileSync(fileURLToPath(new URL("../drizzle/0003_archive.sql", import.meta.url)), "utf8");
    await env.client.unsafe(sql.split("--> statement-breakpoint").pop()!);
    expect(numbers(await admin.json("GET", `/api/vaults/${vaultId}/items`))).toEqual([current.number]);
  });
});

describe("deleting", () => {
  let child: Item;
  let assembly: Item;

  it("is refused while the item is used by an assembly", async () => {
    child = await part("spacer");
    assembly = await part("frame", [`${child.number}_01.001.physcad`]);
    expect((await admin.json("GET", `/api/items/${assembly.id}`)).current.uses[0].itemId).toBe(child.id);
    const r = await admin.req("DELETE", `/api/items/${child.id}`, { confirm: child.number });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: "in_use" });
    expect(r.json().error).toContain(assembly.number);
  });

  it("needs the number typed, no check-out, and the vault admin role", async () => {
    expect((await admin.req("DELETE", `/api/items/${assembly.id}`, { confirm: "AB99999" })).statusCode).toBe(400);
    await admin.json("POST", `/api/items/${assembly.id}/checkout`, {});
    const locked = await admin.req("DELETE", `/api/items/${assembly.id}`, { confirm: assembly.number });
    expect(locked.json().code).toBe("locked");
    await admin.json("POST", `/api/items/${assembly.id}/cancel-checkout`, {});

    const editor = await admin.json("POST", "/api/admin/users", { email: "e@example.com", name: "Editor", password: "editor-password-1" });
    await admin.json("PUT", `/api/vaults/${vaultId}/members/${editor.id}`, { role: "editor" });
    await admin.json("PUT", "/api/admin/settings", { mfaMandatory: false, minPasswordLength: 10, shareDefaults: { formats: ["step", "png"], expiresInDays: 14, requirePassword: false, maxExpiryDays: 90 } });
    const e = new Agent(env.app);
    await e.req("POST", "/api/auth/login", { email: "e@example.com", password: "editor-password-1" });
    await e.refreshCsrf();
    expect((await e.req("DELETE", `/api/items/${assembly.id}`, { confirm: assembly.number })).statusCode).toBe(403);
  });

  it("removes the item, keeps its files in the trash and its history in the audit log", async () => {
    const share = await admin.json("POST", "/api/shares", { target: "baseline", itemId: assembly.id, baselineId: (await admin.json("GET", `/api/items/${assembly.id}`)).current.id, formats: ["native"], expiresInDays: 7 });
    const token = share.url.split("/s/")[1];
    const collection = await admin.json("POST", "/api/collections", { kind: "catalog", name: "Frames" });
    await admin.json("POST", `/api/collections/${collection.id}/items`, { itemIds: [assembly.id] });
    // A Fusion link goes too, so the design can be imported again.
    await env.client`insert into fusion_links (item_id, hub_id, project_id, lineage_id, name, last_version) values (${assembly.id}, 'h', 'p', 'urn:lineage:frame', 'Frame', 1)`;

    const r = await admin.json("DELETE", `/api/items/${assembly.id}`, { confirm: assembly.number.toLowerCase() });
    expect(r).toMatchObject({ ok: true, number: assembly.number });
    expect((await admin.req("GET", `/api/items/${assembly.id}`)).statusCode).toBe(404);

    const root = path.join(env.vaultsRoot, "main");
    expect(existsSync(path.join(root, assembly.number))).toBe(false);
    const trashed = readdirSync(path.join(root, ".trash")).find((d) => d.endsWith(`-${assembly.number}`))!;
    expect(readdirSync(path.join(root, ".trash", trashed))).toContain(`${assembly.number}_01.001.physcad`);
    expect(r.trashedTo).toBe(path.join(".trash", trashed));

    expect((await new Agent(env.app).req("GET", `/api/public/shares/${token}`)).statusCode).toBe(404);
    expect((await admin.json("GET", `/api/collections/${collection.id}`)).items).toEqual([]);
    expect(await env.client`select count(*)::int as n from fusion_links`).toEqual([{ n: 0 }]);
    const audit = await admin.json("GET", "/api/admin/audit?action=item.deleted");
    expect(audit[0]).toMatchObject({ itemId: assembly.id, details: { number: assembly.number, description: "FRAME" } });

    // The child is no longer used, so it can go too; numbers are never reused.
    await admin.json("DELETE", `/api/items/${child.id}`, { confirm: child.number });
    const next = await admin.json("POST", `/api/vaults/${vaultId}/items`, { description: "after deletes" });
    expect(next.number).toBe("AB00005");

    // Rebuilding the index from disk doesn't bring them back.
    const rebuilt = await admin.json("POST", `/api/vaults/${vaultId}/rebuild`);
    expect(rebuilt.imported).toBe(0);
  });
});
