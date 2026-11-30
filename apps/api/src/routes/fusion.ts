import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { fusionLinks, items, revisions, states, vaults } from "../db/schema";
import type { Ctx, User } from "../lib/context";
import { requireAdmin, requireUser, requireVaultRole, vaultRole } from "../lib/auth";
import { signGrant, verifyGrant } from "../lib/crypto";
import { badRequest, notFound } from "../lib/errors";
import { logAudit } from "../lib/audit";
import { getItem, getVault, importFromFusion, rootOf, type IncomingFile } from "../lib/pdm";
import { cleanup, readMultipart } from "../lib/upload";
import {
  authorizeUrl, callbackUrl, connectFusion, designDetail, disconnectFusion, folderContents, fusionConfigured, fusionConnection,
  listHubs, listProjects, rawDesign, versionThumbnail, type FusionEntry,
} from "../lib/fusion";

/** How a Fusion design relates to the PDM, as shown next to it in the Fusion 360 browser. */
type LinkInfo =
  | { visible: true; itemId: string; number: string; description: string; vaultId: string; vaultName: string; lastVersion: number; importedVersions: number[];
      state: { name: string; color: string; isImport: boolean }; updatable: boolean }
  | { visible: false; lastVersion: number };

async function linksFor(ctx: Ctx, user: User, lineageIds: string[]) {
  const out = new Map<string, LinkInfo>();
  if (!lineageIds.length) return out;
  const rows = await ctx.db.select({ l: fusionLinks, i: items, v: vaults }).from(fusionLinks)
    .innerJoin(items, eq(items.id, fusionLinks.itemId))
    .innerJoin(vaults, eq(vaults.id, items.vaultId))
    .where(inArray(fusionLinks.lineageId, lineageIds));
  const roles = new Map<string, boolean>();
  for (const { l, i, v } of rows) {
    if (!roles.has(v.id)) roles.set(v.id, !!(await vaultRole(ctx, user, v.id)));
    if (!roles.get(v.id)) { out.set(l.lineageId, { visible: false, lastVersion: l.lastVersion }); continue; }
    const [latest] = await ctx.db.select({ s: states }).from(revisions).innerJoin(states, eq(states.id, revisions.stateId))
      .where(eq(revisions.itemId, i.id)).orderBy(desc(revisions.revIndex)).limit(1);
    out.set(l.lineageId, {
      visible: true, itemId: i.id, number: i.number, description: i.description, vaultId: v.id, vaultName: v.name,
      lastVersion: l.lastVersion, importedVersions: l.versions.map((x) => x.version),
      state: { name: latest?.s.name ?? "?", color: latest?.s.color ?? "#64748b", isImport: !!latest?.s.isImport },
      updatable: !!latest?.s.isImport,
    });
  }
  return out;
}

const withLinks = async (ctx: Ctx, user: User, entries: FusionEntry[]) => {
  const links = await linksFor(ctx, user, entries.filter((e) => e.kind === "design").map((e) => e.id));
  return entries.map((e) => ({ ...e, link: links.get(e.id) ?? null }));
};

/** The first bytes of a STEP file are "ISO-10303-21;". */
async function looksLikeStep(file: string) {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(256);
    const { bytesRead } = await fh.read(buf, 0, 256, 0);
    return /^(﻿)?\s*ISO-10303-21\s*;/.test(buf.subarray(0, bytesRead).toString("latin1"));
  } finally { await fh.close(); }
}

const importQuery = z.object({
  hub: z.string().min(1).max(300),
  project: z.string().min(1).max(300),
  item: z.string().min(1).max(300),
  vault: z.string().uuid().optional(),
});
const importFields = z.object({
  version: z.coerce.number().int().min(1),
  description: z.string().max(200).optional(),
  comment: z.string().max(2000).default(""),
  projectName: z.string().max(200).default(""),
  folderPath: z.string().max(1000).default(""),
});

export async function fusionRoutes(app: FastifyInstance, ctx: Ctx) {
  const thumbDir = path.join(ctx.config.dataDir, "fusion-thumbs");
  const noThumb = new Map<string, number>(); // version id → retry after (ms)

  app.get("/fusion/status", async (req) => {
    const u = requireUser(req);
    const conn = await fusionConnection(ctx);
    return {
      configured: fusionConfigured(ctx),
      connected: !!conn,
      connectedBy: conn?.connectedBy ?? null,
      connectedAt: conn?.connectedAt ?? null,
      canConnect: u.isAdmin,
      callbackUrl: u.isAdmin ? callbackUrl(ctx, req) : null,
    };
  });

  // ---- connecting the Autodesk account (administrators, from a browser session)
  const statePayload = (req: FastifyRequest) => `fusion-${req.auth!.session!.id.slice(0, 32)}`;

  app.get("/fusion/connect", async (req, reply) => {
    requireAdmin(req);
    if (!fusionConfigured(ctx)) return reply.redirect("/admin/fusion?error=" + encodeURIComponent("Add APS_CLIENT_ID and APS_CLIENT_SECRET to the server first"));
    const state = signGrant(ctx.config.sessionSecret, statePayload(req), 600);
    return reply.redirect(authorizeUrl(ctx, callbackUrl(ctx, req), state));
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>("/fusion/callback", async (req, reply) => {
    const back = (q: string) => reply.redirect(`/admin/fusion?${q}`);
    try {
      const u = requireAdmin(req);
      const q = req.query;
      if (q.error) return back("error=" + encodeURIComponent(q.error_description || q.error));
      if (!q.code || !q.state || !verifyGrant(ctx.config.sessionSecret, q.state, statePayload(req))) {
        return back("error=" + encodeURIComponent("The sign-in link expired or didn't start here: try Connect again"));
      }
      await connectFusion(ctx, q.code, callbackUrl(ctx, req), u.name);
      await logAudit(ctx, req, "fusion.connected");
      return back("connected=1");
    } catch (e) {
      return back("error=" + encodeURIComponent((e as Error).message));
    }
  });

  app.post("/fusion/disconnect", async (req) => {
    requireAdmin(req);
    await disconnectFusion(ctx);
    await logAudit(ctx, req, "fusion.disconnected");
    return { ok: true };
  });

  // ---- browsing (any signed-in user; read-only)
  app.get("/fusion/hubs", async (req) => {
    requireUser(req);
    return listHubs(ctx);
  });

  app.get<{ Params: { hubId: string } }>("/fusion/hubs/:hubId/projects", async (req) => {
    requireUser(req);
    return listProjects(ctx, req.params.hubId);
  });

  app.get<{ Params: { projectId: string; folderId: string } }>("/fusion/projects/:projectId/folders/:folderId", async (req) => {
    const u = requireUser(req);
    return withLinks(ctx, u, await folderContents(ctx, req.params.projectId, req.params.folderId));
  });

  app.get<{ Params: { projectId: string; itemId: string } }>("/fusion/projects/:projectId/items/:itemId", async (req) => {
    const u = requireUser(req);
    const d = await designDetail(ctx, req.params.projectId, req.params.itemId);
    const [entry] = await withLinks(ctx, u, [d.entry]);
    return { ...entry!, parentId: d.parentId, versions: d.versions };
  });

  // Administrators: Autodesk's raw answer for one design, to see which fields it sends.
  app.get<{ Querystring: { project?: string; item?: string } }>("/fusion/raw", async (req) => {
    requireAdmin(req);
    const { project, item } = req.query;
    if (!project || !item) throw badRequest("project and item are required");
    return rawDesign(ctx, project, item);
  });

  app.get<{ Querystring: { project?: string; version?: string } }>("/fusion/thumbnail", async (req, reply) => {
    requireUser(req);
    const { project, version } = req.query;
    if (!project || !version) throw badRequest("project and version are required");
    const key = createHash("sha256").update(version).digest("hex");
    const file = path.join(thumbDir, `${key}.png`);
    let png: Buffer | null = await readFile(file).catch(() => null);
    if (!png) {
      if ((noThumb.get(version) ?? 0) > Date.now()) throw notFound("No preview");
      png = await versionThumbnail(ctx, project, version).catch(() => null);
      if (!png) { noThumb.set(version, Date.now() + 15 * 60_000); throw notFound("No preview"); }
      // A version never changes, so its preview can be kept for good.
      await mkdir(thumbDir, { recursive: true });
      await writeFile(file, png);
    }
    reply.header("content-type", "image/png");
    reply.header("cache-control", "private, max-age=604800, immutable");
    return reply.send(png);
  });

  // ---- importing: the user exports the STEP from Fusion and uploads it here
  app.post<{ Querystring: Record<string, string> }>("/fusion/import", async (req) => {
    const q = importQuery.parse(req.query);
    if (!req.isMultipart()) throw badRequest("Send the STEP file as multipart/form-data (field name: step)");
    const [link] = await ctx.db.select().from(fusionLinks).where(eq(fusionLinks.lineageId, q.item));
    const vaultId = link ? (await getItem(ctx.db, link.itemId)).vaultId : q.vault;
    if (!vaultId) throw badRequest("Choose the vault to import into");
    const { user } = await requireVaultRole(ctx, req, vaultId, "editor");
    const v = await getVault(ctx.db, vaultId);
    const { fields, incoming } = await readMultipart(req, rootOf(ctx, v));
    try {
      const f = importFields.parse(fields);
      const steps = incoming.filter((x) => x.kind === "step");
      if (steps.length !== 1 || incoming.length !== 1) throw badRequest("Send exactly one file, named step");
      if (!(await looksLikeStep(steps[0]!.tmpPath))) throw badRequest("That isn't a STEP file: in Fusion use File → Export and pick STEP (*.step, *.stp)");
      const d = await designDetail(ctx, q.project, q.item);
      if (d.entry.kind !== "design") throw badRequest("Only Fusion 360 designs can be imported");
      const ver = d.versions.find((x) => x.version === f.version);
      if (!ver) throw badRequest(`Version ${f.version} doesn't exist in Fusion 360`);

      // Keep Autodesk's preview of that version as the baseline's picture (best effort).
      const png = await versionThumbnail(ctx, q.project, ver.id).catch(() => null);
      if (png) {
        const tmpPath = path.join(rootOf(ctx, v), ".plm-tmp", randomBytes(10).toString("hex"));
        await writeFile(tmpPath, png);
        incoming.push({ kind: "png", tmpPath, size: png.length, sha256: createHash("sha256").update(png).digest("hex") } satisfies IncomingFile);
      }
      const r = await importFromFusion(ctx, user, {
        vaultId: link ? null : vaultId,
        description: f.description?.trim() || null,
        comment: f.comment,
        incoming,
        source: {
          hubId: q.hub, projectId: q.project, lineageId: q.item, name: d.entry.name, projectName: f.projectName,
          folderPath: f.folderPath, webUrl: d.entry.webUrl, version: ver.version, versionId: ver.id,
        },
      });
      await logAudit(ctx, req, r.created ? "fusion.imported" : "fusion.updated", {
        vaultId: r.vault.id, itemId: r.item.id,
        details: { design: d.entry.name, version: ver.version, baseline: r.baseline.label, project: f.projectName },
      });
      if (ctx.enqueue) await ctx.enqueue("derive-glb", { baselineId: r.baseline.id });
      return { created: r.created, item: { id: r.item.id, number: r.item.number, description: r.item.description }, baseline: { id: r.baseline.id, label: r.baseline.label } };
    } catch (e) {
      await cleanup(incoming);
      throw e;
    }
  });

  // ---- an item's Fusion source, for the item page
  app.get<{ Params: { id: string } }>("/items/:id/fusion", async (req) => {
    const item = await getItem(ctx.db, req.params.id);
    await requireVaultRole(ctx, req, item.vaultId, "viewer");
    const [l] = await ctx.db.select().from(fusionLinks).where(eq(fusionLinks.itemId, item.id));
    if (!l) return null;
    const [latest] = await ctx.db.select({ s: states }).from(revisions).innerJoin(states, eq(states.id, revisions.stateId))
      .where(and(eq(revisions.itemId, item.id))).orderBy(desc(revisions.revIndex)).limit(1);
    // What's in Fusion now (best effort: the item page works without the Autodesk connection).
    let latestVersion: number | null = null;
    let liveError: string | null = null;
    // Items imported before the link could be built have none stored: take it from Fusion now.
    let webUrl = l.webUrl;
    try {
      const d = await designDetail(ctx, l.projectId, l.lineageId);
      latestVersion = d.versions[0]?.version ?? null;
      webUrl ??= d.entry.webUrl;
    } catch (e) { liveError = (e as Error).message; }
    return {
      hubId: l.hubId, projectId: l.projectId, lineageId: l.lineageId, name: l.name, projectName: l.projectName, folderPath: l.folderPath,
      webUrl, lastVersion: l.lastVersion, versions: l.versions, latestVersion, liveError,
      updatable: !!latest?.s.isImport,
    };
  });
}
