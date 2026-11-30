/**
 * Read-only access to Fusion 360 designs through Autodesk Platform Services (APS).
 *
 * One Autodesk account is connected for the whole server by an administrator (3-legged OAuth, scope data:read).
 * Its tokens are kept encrypted in the settings table. Nothing here writes to Autodesk and nothing is converted:
 * people export STEP from Fusion themselves and import it through /api/fusion/import.
 */
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { settings } from "../db/schema";
import type { Ctx } from "./context";
import { decrypt, encrypt } from "./crypto";
import { HttpError, conflict } from "./errors";
import { originOf } from "./auth";

export const FUSION_SCOPES = "data:read viewables:read";
const KEY = "fusion";

type Stored = {
  accessToken: string; // encrypted
  refreshToken: string; // encrypted
  expiresAt: number; // ms
  connectedBy: string;
  connectedAt: string;
};

export function fusionConfigured(ctx: Ctx) {
  return !!(ctx.config.apsClientId && ctx.config.apsClientSecret);
}

export function callbackUrl(ctx: Ctx, req: FastifyRequest) {
  return ctx.config.apsCallbackUrl || `${originOf(ctx, req)}/api/fusion/callback`;
}

export function authorizeUrl(ctx: Ctx, redirectUri: string, state: string) {
  const q = new URLSearchParams({ response_type: "code", client_id: ctx.config.apsClientId, redirect_uri: redirectUri, scope: FUSION_SCOPES, state });
  return `${ctx.config.apsBaseUrl}/authentication/v2/authorize?${q}`;
}

async function readStored(ctx: Ctx): Promise<Stored | null> {
  const [row] = await ctx.db.select().from(settings).where(eq(settings.key, KEY));
  return (row?.value as Stored | undefined) ?? null;
}
async function writeStored(ctx: Ctx, s: Stored) {
  await ctx.db.insert(settings).values({ key: KEY, value: s }).onConflictDoUpdate({ target: settings.key, set: { value: s } });
}

export async function fusionConnection(ctx: Ctx) {
  const s = await readStored(ctx);
  return s ? { connectedBy: s.connectedBy, connectedAt: s.connectedAt } : null;
}
export async function disconnectFusion(ctx: Ctx) {
  await ctx.db.delete(settings).where(eq(settings.key, KEY));
}

type TokenResponse = { access_token: string; refresh_token: string; expires_in: number };

async function tokenRequest(ctx: Ctx, form: Record<string, string>): Promise<TokenResponse> {
  const basic = Buffer.from(`${ctx.config.apsClientId}:${ctx.config.apsClientSecret}`).toString("base64");
  const res = await fetch(`${ctx.config.apsBaseUrl}/authentication/v2/token`, {
    method: "POST",
    headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  });
  const body = await res.json().catch(() => ({})) as Partial<TokenResponse> & { error?: string; error_description?: string; developerMessage?: string };
  if (!res.ok || !body.access_token) {
    const why = body.error_description || body.developerMessage || body.error || `HTTP ${res.status}`;
    throw new HttpError(res.status >= 500 ? 502 : 400, `Autodesk refused the sign-in: ${why}`, "fusion_auth");
  }
  return body as TokenResponse;
}

async function store(ctx: Ctx, t: TokenResponse, who: { connectedBy: string; connectedAt: string }) {
  const secret = ctx.config.sessionSecret;
  await writeStored(ctx, {
    accessToken: encrypt(secret, t.access_token),
    refreshToken: encrypt(secret, t.refresh_token),
    expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
    ...who,
  });
}

/** Finish the OAuth sign-in: swap the code for tokens and keep them. */
export async function connectFusion(ctx: Ctx, code: string, redirectUri: string, userName: string) {
  const t = await tokenRequest(ctx, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
  await store(ctx, t, { connectedBy: userName, connectedAt: new Date().toISOString() });
}

const reconnect = () => conflict("The Autodesk connection has expired or was revoked: an administrator needs to connect it again (Admin → Fusion 360)", "fusion_reconnect");

// Autodesk refresh tokens can be used once: serialise refreshes inside this process.
let refreshing: Promise<string> | null = null;

async function accessToken(ctx: Ctx, force = false): Promise<string> {
  if (!fusionConfigured(ctx)) throw conflict("Fusion 360 isn't set up: add APS_CLIENT_ID and APS_CLIENT_SECRET to the server", "fusion_not_configured");
  const s = await readStored(ctx);
  if (!s) throw conflict("No Autodesk account is connected yet: an administrator can connect one in Admin → Fusion 360", "fusion_not_connected");
  const secret = ctx.config.sessionSecret;
  if (!force && s.expiresAt - Date.now() > 60_000) return decrypt(secret, s.accessToken);
  if (!refreshing) {
    refreshing = (async () => {
      try {
        // Another process may have refreshed already: read again before spending the refresh token.
        const fresh = await readStored(ctx);
        if (!fresh) throw reconnect();
        if (fresh.refreshToken !== s.refreshToken && fresh.expiresAt - Date.now() > 60_000) return decrypt(secret, fresh.accessToken);
        let t: TokenResponse;
        try {
          t = await tokenRequest(ctx, { grant_type: "refresh_token", refresh_token: decrypt(secret, fresh.refreshToken), scope: FUSION_SCOPES });
        } catch (e) {
          if (e instanceof HttpError && e.status === 400) throw reconnect();
          throw e;
        }
        await store(ctx, t, { connectedBy: fresh.connectedBy, connectedAt: fresh.connectedAt });
        return t.access_token;
      } finally { refreshing = null; }
    })();
  }
  return refreshing;
}

/** GET a path on the APS API as the connected account. Retries once with a fresh token on 401. */
export async function apsFetch(ctx: Ctx, pathOrUrl: string, opts: { accept?: string } = {}): Promise<Response> {
  const url = pathOrUrl.startsWith("/") ? `${ctx.config.apsBaseUrl}${pathOrUrl}` : pathOrUrl;
  // Only ever send the token to Autodesk's own API host.
  if (new URL(url).origin !== new URL(ctx.config.apsBaseUrl).origin) throw new HttpError(502, "Unexpected Autodesk address", "fusion_api");
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(ctx, attempt > 0);
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: opts.accept ?? "application/vnd.api+json, application/json" } });
    if (res.status === 401 && attempt === 0) continue;
    return res;
  }
  throw reconnect();
}

async function apsJson<T = any>(ctx: Ctx, pathOrUrl: string): Promise<T> {
  const res = await apsFetch(ctx, pathOrUrl);
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (res.status === 401) throw reconnect();
  if (res.status === 403) throw new HttpError(403, "The connected Autodesk account has no access to this", "fusion_forbidden");
  if (res.status === 404) throw new HttpError(404, "Not found in Fusion 360 (it may have been moved or deleted)", "not_found");
  if (!res.ok) {
    const why = body?.errors?.[0]?.detail ?? body?.developerMessage ?? body?.reason ?? `HTTP ${res.status}`;
    throw new HttpError(502, `Autodesk API error: ${why}`, "fusion_api");
  }
  return body as T;
}

/** All pages of a JSON:API list (following links.next on the API host, at most 20 pages). */
async function apsList(ctx: Ctx, path: string) {
  const data: any[] = [];
  const included: any[] = [];
  let next: string | null = path;
  for (let page = 0; next && page < 20; page++) {
    const body: any = await apsJson(ctx, next);
    data.push(...(body?.data ?? []));
    included.push(...(body?.included ?? []));
    next = body?.links?.next?.href ?? null;
  }
  return { data, included };
}

const seg = (s: string) => encodeURIComponent(s);

// ---------------------------------------------------------------- shapes returned to the browser

export type FusionHub = { id: string; name: string; region: string | null; kind: string };
export type FusionProject = { id: string; name: string; rootFolderId: string | null };
export type FusionEntry = {
  kind: "folder" | "design" | "file";
  id: string;
  name: string;
  fileType: string | null;
  createdAt: string | null; createdBy: string | null;
  modifiedAt: string | null; modifiedBy: string | null;
  version: number | null; versionId: string | null;
  webUrl: string | null;
};
export type FusionVersion = { id: string; version: number; name: string; createdAt: string | null; createdBy: string | null; modifiedAt: string | null; modifiedBy: string | null; description: string | null };

export async function listHubs(ctx: Ctx): Promise<FusionHub[]> {
  const { data } = await apsList(ctx, "/project/v1/hubs");
  return data.map((h) => ({
    id: h.id, name: h.attributes?.name ?? h.id, region: h.attributes?.region ?? null, kind: String(h.attributes?.extension?.type ?? ""),
  })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function listProjects(ctx: Ctx, hubId: string): Promise<FusionProject[]> {
  const { data } = await apsList(ctx, `/project/v1/hubs/${seg(hubId)}/projects?page[limit]=100`);
  return data.map((p) => ({ id: p.id, name: p.attributes?.name ?? p.id, rootFolderId: p.relationships?.rootFolder?.data?.id ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function isDesign(type: string) {
  return /fusion360:Design$/i.test(type) || /:FusionDesign$/i.test(type);
}

/**
 * The design's page on Fusion's website, for hubs whose API answers carry no links.webView (Fusion team hubs).
 * Fusion project ids are "a." + base64("business:<team>#<project number>"); the page is
 * https://<team>.autodesk360.com/g/projects/<project number>/data/<base64url folder id>/<base64url item id>/viewer
 * (the folder the design is in, then the design's lineage id; taken from a real Fusion team page).
 */
export function fusionWebUrl(projectId: string, folderId: string | null | undefined, itemId: string | null | undefined): string | null {
  if (!folderId || !itemId || !projectId.startsWith("a.")) return null;
  let decoded: string;
  try { decoded = Buffer.from(projectId.slice(2), "base64").toString("utf8"); } catch { return null; }
  const m = decoded.match(/^[a-z]+:([a-z0-9-]+)#(\d+)$/i);
  if (!m) return null;
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  return `https://${m[1]!.toLowerCase()}.autodesk360.com/g/projects/${m[2]}/data/${b64(folderId)}/${b64(itemId)}/viewer`;
}

function toEntry(item: any, version: any | undefined, projectId: string, folderId?: string | null): FusionEntry {
  const a = item.attributes ?? {};
  const va = version?.attributes ?? {};
  if (item.type === "folders") {
    return {
      kind: "folder", id: item.id, name: a.displayName ?? a.name ?? item.id, fileType: null,
      createdAt: a.createTime ?? null, createdBy: a.createUserName ?? null, modifiedAt: a.lastModifiedTime ?? null, modifiedBy: a.lastModifiedUserName ?? null,
      version: null, versionId: null, webUrl: item.links?.webView?.href ?? null,
    };
  }
  const type = String(a.extension?.type ?? "");
  return {
    kind: isDesign(type) ? "design" : "file",
    id: item.id,
    name: a.displayName ?? va.displayName ?? va.name ?? item.id,
    fileType: va.fileType ?? null,
    createdAt: a.createTime ?? null, createdBy: a.createUserName ?? null,
    modifiedAt: va.lastModifiedTime ?? a.lastModifiedTime ?? null, modifiedBy: va.lastModifiedUserName ?? a.lastModifiedUserName ?? null,
    version: typeof va.versionNumber === "number" ? va.versionNumber : null,
    versionId: version?.id ?? item.relationships?.tip?.data?.id ?? null,
    webUrl: item.links?.webView?.href ?? version?.links?.webView?.href
      ?? fusionWebUrl(projectId, item.relationships?.parent?.data?.id ?? folderId, item.id),
  };
}

export async function folderContents(ctx: Ctx, projectId: string, folderId: string): Promise<FusionEntry[]> {
  const { data, included } = await apsList(ctx, `/data/v1/projects/${seg(projectId)}/folders/${seg(folderId)}/contents?page[limit]=200`);
  const versions = new Map(included.filter((x) => x.type === "versions").map((x) => [x.id, x]));
  return data
    .filter((x) => !x.attributes?.hidden)
    .map((x) => toEntry(x, versions.get(x.relationships?.tip?.data?.id), projectId, folderId))
    .sort((a, b) => (a.kind === "folder" ? 0 : 1) - (b.kind === "folder" ? 0 : 1) || a.name.localeCompare(b.name));
}

export async function designDetail(ctx: Ctx, projectId: string, itemId: string) {
  const body: any = await apsJson(ctx, `/data/v1/projects/${seg(projectId)}/items/${seg(itemId)}`);
  const tip = (body?.included ?? []).find((x: any) => x.type === "versions");
  const entry = toEntry(body.data, tip, projectId);
  const parentId: string | null = body.data?.relationships?.parent?.data?.id ?? null;
  const { data } = await apsList(ctx, `/data/v1/projects/${seg(projectId)}/items/${seg(itemId)}/versions?page[limit]=100`);
  const versions: FusionVersion[] = data.map((v) => {
    const a = v.attributes ?? {};
    return {
      id: v.id, version: a.versionNumber, name: a.displayName ?? a.name ?? "",
      createdAt: a.createTime ?? null, createdBy: a.createUserName ?? null,
      modifiedAt: a.lastModifiedTime ?? null, modifiedBy: a.lastModifiedUserName ?? null,
      description: a.extension?.data?.description ?? a.extension?.data?.comment ?? null,
    };
  }).filter((v) => typeof v.version === "number").sort((a, b) => b.version - a.version);
  return { entry, parentId, versions };
}

/** What Autodesk returns for a design and its versions, unchanged (for administrators diagnosing missing fields). */
export async function rawDesign(ctx: Ctx, projectId: string, itemId: string) {
  return {
    item: await apsJson(ctx, `/data/v1/projects/${seg(projectId)}/items/${seg(itemId)}`),
    versions: await apsJson(ctx, `/data/v1/projects/${seg(projectId)}/items/${seg(itemId)}/versions?page[limit]=3`),
  };
}

/** The PNG preview Autodesk keeps for a version, or null when there isn't one. */
export async function versionThumbnail(ctx: Ctx, projectId: string, versionId: string): Promise<Buffer | null> {
  let href: string | null = null;
  try {
    const v: any = await apsJson(ctx, `/data/v1/projects/${seg(projectId)}/versions/${seg(versionId)}`);
    href = v?.data?.relationships?.thumbnails?.meta?.link?.href ?? null;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
  const url = href ?? `/modelderivative/v2/designdata/${Buffer.from(versionId).toString("base64url")}/thumbnail`;
  const sep = url.includes("?") ? "&" : "?";
  const res = await apsFetch(ctx, `${url}${sep}width=400&height=400`, { accept: "image/png" });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? buf : null;
}
