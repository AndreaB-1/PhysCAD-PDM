/**
 * Integration harness for the desktop agent's tests (apps/agent/tests).
 * Starts the real API on PORT with a fresh database, an admin signed in with 2FA and one vault,
 * then prints one JSON line: {"server", "vaultId", "control"}.
 * The control port has GET /approve?url=<verificationUriComplete>, which approves a device sign-in
 * as the admin — standing in for the person clicking "Approve" in the browser.
 *
 *   DATABASE_URL=postgres://…/plm_agent_it PORT=18090 npx tsx test/agent-it-server.ts
 */
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { users, vaults } from "../src/db/schema";
import { importFromFusion, rootOf } from "../src/lib/pdm";
import { makeApp, signInAdmin } from "./helpers";

const port = Number(process.env.PORT ?? 18090);
const controlPort = Number(process.env.CONTROL_PORT ?? port + 1);

const { app, ctx } = await makeApp();
const { a } = await signInAdmin(app);
const vault = await a.json("POST", "/api/vaults", { name: "Agent IT", folder: "agent-it", prefix: "IT", digits: 4 });
await app.listen({ host: "127.0.0.1", port });

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/fusion-item") {
      // An item as a Fusion 360 import leaves it: one checked-in STEP, no PhysCAD file.
      const [admin] = await ctx.db.select().from(users).where(eq(users.email, "admin@example.com"));
      const [v] = await ctx.db.select().from(vaults).where(eq(vaults.id, vault.id));
      const step = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
      const dir = path.join(rootOf(ctx, v!), ".plm-tmp");
      await mkdir(dir, { recursive: true });
      const tmpPath = path.join(dir, randomBytes(8).toString("hex"));
      await writeFile(tmpPath, step);
      const n = randomBytes(4).toString("hex");
      const r = await importFromFusion(ctx, admin!, {
        vaultId: vault.id, description: `fusion part ${n}`, comment: "",
        incoming: [{ kind: "step", tmpPath, size: step.length, sha256: createHash("sha256").update(step).digest("hex") }],
        source: { hubId: "h", projectId: "p", lineageId: `urn:lineage:${n}`, name: `Fusion part ${n}`, projectName: "P", folderPath: "P", webUrl: null, version: 1, versionId: `urn:v:${n}?version=1` },
      });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ itemId: r.item.id, number: r.item.number }));
      return;
    }
    if (u.pathname === "/approve") {
      const code = new URL(u.searchParams.get("url") ?? "").searchParams.get("code") ?? "";
      await a.json("POST", "/api/device/approve", { code, approve: true });
      res.writeHead(200).end("ok");
      return;
    }
    res.writeHead(404).end();
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
}).listen(controlPort, "127.0.0.1");

console.log(JSON.stringify({ server: `http://127.0.0.1:${port}`, vaultId: vault.id, control: `http://127.0.0.1:${controlPort}` }));
