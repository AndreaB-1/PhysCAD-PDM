import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, Box, ChevronRight, Cloud, Copy, ExternalLink, FileBox, Folder, LayoutGrid, PlugZap, RefreshCw, Rows3, Unplug, Upload,
} from "lucide-react";
import { ApiError, api, fmtAgo, fmtDate, fmtSize, get, post } from "../api";
import { Button, Card, Chip, Dialog, Empty, ErrorText, Field, Input, PageHeader, Select, Spinner, StateChip, Textarea, cx } from "../components/ui";
import { useMe, useVaults, type Vault } from "../session";
import { toast, toastError } from "../toast";

// ------------------------------------------------------------------ types

type FusionStatus = { configured: boolean; connected: boolean; connectedBy: string | null; connectedAt: string | null; canConnect: boolean; callbackUrl: string | null };
type Hub = { id: string; name: string; region: string | null };
type Project = { id: string; name: string; rootFolderId: string | null };
type LinkInfo =
  | { visible: true; itemId: string; number: string; description: string; vaultId: string; vaultName: string; lastVersion: number; importedVersions: number[];
      state: { name: string; color: string; isImport: boolean }; updatable: boolean }
  | { visible: false; lastVersion: number };
type Entry = {
  kind: "folder" | "design" | "file"; id: string; name: string; fileType: string | null;
  createdAt: string | null; createdBy: string | null; modifiedAt: string | null; modifiedBy: string | null;
  version: number | null; versionId: string | null; webUrl: string | null; link: LinkInfo | null;
};
type Version = { id: string; version: number; name: string; createdAt: string | null; createdBy: string | null; modifiedAt: string | null; modifiedBy: string | null; description: string | null };
type Detail = Entry & { parentId: string | null; versions: Version[] };
type Crumb = { id: string; name: string };
type FusionSearch = { hub?: string; project?: string; pname?: string; trail?: Crumb[] };

/** Where a design lives, for the import: which hub and project, and the folder path shown in the PDM. */
type Place = { hubId: string; projectId: string; projectName: string; folderPath: string };

const FUSION_COLOR = "#14b8a6";
const enc = encodeURIComponent;

// ------------------------------------------------------------------ small pieces

function FusionThumb({ projectId, versionId, className }: { projectId: string; versionId: string | null; className?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className={cx("checker flex items-center justify-center overflow-hidden", className)}>
      {versionId && !failed
        ? <img src={`/api/fusion/thumbnail?project=${enc(projectId)}&version=${enc(versionId)}`} alt="" loading="lazy" onError={() => setFailed(true)} className="h-full w-full object-contain" />
        : <svg viewBox="0 0 24 24" className="size-10 text-muted/50" fill="none" stroke="currentColor" strokeWidth="1.2"><path d="M12 2 3 7v10l9 5 9-5V7z" /><path d="m3 7 9 5 9-5M12 12v10" /></svg>}
    </div>
  );
}

type Status = "none" | "imported" | "update" | "elsewhere" | "moved-on";
function statusOf(e: Entry): Status {
  const l = e.link;
  if (!l) return "none";
  if (!l.visible) return "elsewhere";
  if (e.version && e.version > l.lastVersion) return l.updatable ? "update" : "moved-on";
  return "imported";
}

function LinkChip({ e }: { e: Entry }) {
  const s = statusOf(e);
  const l = e.link;
  if (s === "none") return <Chip title="Not in the PDM yet">Not imported</Chip>;
  if (s === "elsewhere") return <Chip color="#64748b" title="Imported into a vault you don't have access to">Imported</Chip>;
  if (!l || !l.visible) return null;
  if (s === "update") return <Chip color="#f59e0b" title={`${l.number} has v${l.lastVersion}; Fusion has v${e.version}`}><RefreshCw className="size-3" />v{l.lastVersion} → v{e.version}</Chip>;
  return <Chip color={l.state.color} title={`${l.number} in ${l.vaultName} · ${l.state.name}${s === "moved-on" ? ` · Fusion has v${e.version}` : ""}`}><span className="mono">{l.number}</span></Chip>;
}

function CopyText({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2">
      <code className="mono min-w-0 flex-1 truncate rounded-md border border-line bg-panel2 px-2 py-1.5 text-xs">{text}</code>
      <Button size="sm" onClick={async () => { try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { toast("Select the text and copy it", "error"); } }}><Copy className="size-3.5" />Copy</Button>
    </div>
  );
}

/** Fusion names may contain characters the vault doesn't allow in descriptions: replace them with spaces. */
function cleanDescription(name: string, vault: Vault | undefined) {
  const s = name.replace(/\s+/g, " ").trim();
  if (!vault?.uppercaseDescriptions) return s;
  return s.toUpperCase().replace(/[^A-Z0-9 \-_.()&+/,]/g, " ").replace(/\s+/g, " ").trim().replace(/^[^A-Z0-9]+/, "");
}

function useFusionStatus() {
  return useQuery({ queryKey: ["fusion", "status"], queryFn: () => get<FusionStatus>("fusion/status") });
}

/** Shown in place of the browser when Fusion isn't set up or connected. */
function NotReady({ status }: { status: FusionStatus }) {
  if (!status.configured) return (
    <Empty icon={<Cloud className="size-12" />} title="Fusion 360 isn't set up yet">
      {status.canConnect
        ? <div className="space-y-3"><p>Register an app with Autodesk and add its keys to the server. It takes about five minutes.</p><Link to={"/admin/fusion" as never}><Button variant="primary">Set up Fusion 360</Button></Link></div>
        : "Ask an administrator to connect Fusion 360."}
    </Empty>
  );
  return (
    <Empty icon={<PlugZap className="size-12" />} title="No Autodesk account connected">
      {status.canConnect
        ? <div className="space-y-3"><p>Sign in with the Autodesk account that holds your Fusion designs. The PDM only reads from it.</p><a href="/api/fusion/connect"><Button variant="primary"><PlugZap className="size-4" />Connect Autodesk account</Button></a></div>
        : "Ask an administrator to connect an Autodesk account."}
    </Empty>
  );
}

function ApiProblem({ error }: { error: unknown }) {
  const me = useMe();
  if (!error) return null;
  const code = error instanceof ApiError ? error.code : undefined;
  return (
    <div className="space-y-2">
      <ErrorText error={error} />
      {code === "fusion_reconnect" && me.data?.user?.isAdmin && <a href="/api/fusion/connect"><Button size="sm"><PlugZap className="size-3.5" />Connect again</Button></a>}
    </div>
  );
}

// ------------------------------------------------------------------ the browser

export function FusionPage() {
  const search = useSearch({ strict: false }) as FusionSearch;
  const nav = useNavigate();
  const me = useMe();
  const status = useFusionStatus();
  const ready = !!status.data?.configured && !!status.data?.connected;
  const hubs = useQuery({ queryKey: ["fusion", "hubs"], queryFn: () => get<Hub[]>("fusion/hubs"), enabled: ready, staleTime: 5 * 60_000 });
  const hubId = search.hub ?? (hubs.data?.length === 1 ? hubs.data[0]!.id : undefined);
  const hub = hubs.data?.find((h) => h.id === hubId);
  const projects = useQuery({ queryKey: ["fusion", "projects", hubId], queryFn: () => get<Project[]>(`fusion/hubs/${enc(hubId!)}/projects`), enabled: ready && !!hubId, staleTime: 5 * 60_000 });
  const trail = search.trail ?? [];
  const folder = trail[trail.length - 1];
  const contents = useQuery({
    queryKey: ["fusion", "folder", search.project, folder?.id],
    queryFn: () => get<Entry[]>(`fusion/projects/${enc(search.project!)}/folders/${enc(folder!.id)}`),
    enabled: ready && !!search.project && !!folder,
  });
  const [q, setQ] = useState("");
  const [show, setShow] = useState<"all" | "none" | "imported" | "update">("all");
  const [view, setView] = useState<"grid" | "table">(() => { try { return (localStorage.getItem("view") as "grid") || "grid"; } catch { return "grid"; } });
  const [open, setOpen] = useState<Entry | null>(null);
  useEffect(() => { setQ(""); }, [folder?.id, search.project]);

  const go = (s: FusionSearch) => nav({ to: "/fusion" as never, search: s as never });
  const openProject = (p: Project) => p.rootFolderId && go({ hub: hubId, project: p.id, pname: p.name, trail: [{ id: p.rootFolderId, name: p.name }] });
  const openFolder = (e: Entry) => go({ ...search, hub: hubId, trail: [...trail, { id: e.id, name: e.name }] });
  const setV = (v: "grid" | "table") => { setView(v); try { localStorage.setItem("view", v); } catch { /* */ } };

  const place: Place | null = hubId && search.project ? { hubId, projectId: search.project, projectName: search.pname ?? "", folderPath: trail.map((c) => c.name).join(" / ") } : null;
  const entries = contents.data ?? [];
  const needle = q.trim().toLowerCase();
  const folders = entries.filter((e) => e.kind === "folder" && (!needle || e.name.toLowerCase().includes(needle)));
  // Designs first; other files (PDFs, uploads) after them, greyed out.
  const designs = entries.filter((e) => e.kind !== "folder" && (!needle || e.name.toLowerCase().includes(needle)))
    .sort((x, y) => (x.kind === "design" ? 0 : 1) - (y.kind === "design" ? 0 : 1))
    .filter((e) => show === "all" || (e.kind === "design" && (show === "none" ? statusOf(e) === "none" : show === "update" ? statusOf(e) === "update" : ["imported", "update", "moved-on", "elsewhere"].includes(statusOf(e)))));
  const counts = useMemo(() => {
    const ds = entries.filter((e) => e.kind === "design");
    return { total: ds.length, imported: ds.filter((e) => statusOf(e) !== "none").length, updates: ds.filter((e) => statusOf(e) === "update").length };
  }, [entries]);

  if (status.error) return <ErrorText error={status.error} />;
  if (!status.data) return <div className="flex justify-center py-16"><Spinner /></div>;

  const crumbs: ReactNode[] = [
    <button key="hub" onClick={() => go({ hub: hubId })} className="hover:text-fg">{hub?.name ?? "Fusion 360"}</button>,
    ...trail.map((c, i) => (
      <button key={c.id} onClick={() => go({ ...search, trail: trail.slice(0, i + 1) })} className={cx("hover:text-fg", i === trail.length - 1 && "font-medium text-fg")}>{c.name}</button>
    )),
  ];

  return (
    <div>
      <PageHeader
        title={<span className="flex items-center gap-2"><Cloud className="size-5" style={{ color: FUSION_COLOR }} />Fusion 360</span>}
        subtitle={ready ? "Your Fusion designs, read-only. Export a STEP from Fusion and import it to bring a design into a vault." : undefined}
        actions={ready && hubs.data && hubs.data.length > 1 && (
          <Select value={hubId ?? ""} onChange={(e) => go({ hub: e.target.value })}>
            {!hubId && <option value="">Choose a hub…</option>}
            {hubs.data.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          </Select>
        )} />

      {!ready ? <NotReady status={status.data} /> : <>
        <ApiProblem error={hubs.error ?? projects.error ?? contents.error} />
        {trail.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-1 text-sm text-muted">
            {crumbs.map((c, i) => <span key={i} className="flex items-center gap-1">{i > 0 && <ChevronRight className="size-3.5" />}{c}</span>)}
          </div>
        )}

        {!hubId ? (hubs.data ? <Empty icon={<Cloud className="size-10" />} title={hubs.data.length ? "Choose a hub" : "No hubs"}>{!hubs.data.length && "The connected Autodesk account has no Fusion hubs."}</Empty> : !hubs.error && <div className="flex justify-center py-16"><Spinner /></div>)
          : !search.project ? (
            !projects.data ? (!projects.error && <div className="flex justify-center py-16"><Spinner /></div>) : (
              <>
                <div className="mb-4 flex items-center gap-2">
                  <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter projects…" className="max-w-xs" />
                  <span className="text-sm text-muted">{projects.data.length} projects</span>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">
                  {projects.data.filter((p) => !needle || p.name.toLowerCase().includes(needle)).map((p) => (
                    <button key={p.id} onClick={() => openProject(p)} disabled={!p.rootFolderId}
                      className="flex items-center gap-3 rounded-lg border border-line bg-panel p-4 text-left transition hover:border-accent/60 hover:shadow-md disabled:opacity-50">
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-md" style={{ background: FUSION_COLOR + "1f", color: FUSION_COLOR }}><Folder className="size-5" /></span>
                      <span className="min-w-0 truncate font-medium">{p.name}</span>
                    </button>
                  ))}
                </div>
              </>
            )
          ) : (
            <>
              <div className="mb-4 flex flex-wrap items-center gap-2">
                {trail.length > 1 && <Button size="sm" variant="ghost" onClick={() => go({ ...search, trail: trail.slice(0, -1) })}><ArrowLeft className="size-3.5" />Up</Button>}
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by name…" className="max-w-xs" />
                <Select value={show} onChange={(e) => setShow(e.target.value as typeof show)}>
                  <option value="all">All designs</option>
                  <option value="none">Not imported</option>
                  <option value="imported">Imported</option>
                  <option value="update">Newer in Fusion</option>
                </Select>
                {contents.data && <span className="text-sm text-muted">{counts.total} designs · {counts.imported} imported{counts.updates ? ` · ${counts.updates} newer in Fusion` : ""}</span>}
                <div className="ml-auto flex items-center gap-2">
                  <Button size="sm" variant="ghost" title="Reload from Autodesk" onClick={() => contents.refetch()}><RefreshCw className={cx("size-3.5", contents.isFetching && "animate-spin")} /></Button>
                  <div className="flex rounded-md border border-line">
                    <button onClick={() => setV("grid")} className={cx("p-2", view === "grid" ? "bg-panel2 text-fg" : "text-muted")}><LayoutGrid className="size-4" /></button>
                    <button onClick={() => setV("table")} className={cx("p-2", view === "table" ? "bg-panel2 text-fg" : "text-muted")}><Rows3 className="size-4" /></button>
                  </div>
                </div>
              </div>
              {!contents.data ? (!contents.error && <div className="flex justify-center py-16"><Spinner /></div>) : <>
                {folders.length > 0 && (
                  <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(210px,1fr))]">
                    {folders.map((f) => (
                      <button key={f.id} onClick={() => openFolder(f)} className="flex items-center gap-2 rounded-md border border-line bg-panel px-3 py-2 text-left text-sm hover:border-accent/60">
                        <Folder className="size-4 shrink-0 text-muted" /><span className="truncate">{f.name}</span>
                      </button>
                    ))}
                  </div>
                )}
                {designs.length === 0 && folders.length === 0 && <Empty icon={<Box className="size-10" />} title={needle || show !== "all" ? "Nothing matches" : "This folder is empty"} />}
                {designs.length > 0 && place && (view === "grid" ? (
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(210px,1fr))] sm:gap-4">
                    {designs.map((e) => (
                      <button key={e.id} onClick={() => e.kind === "design" && setOpen(e)} disabled={e.kind !== "design"} title={e.kind !== "design" ? "Not a Fusion design: only designs can be imported" : undefined}
                        className={cx("group overflow-hidden rounded-lg border border-line bg-panel text-left transition", e.kind === "design" ? "hover:border-accent/60 hover:shadow-md" : "opacity-60")}>
                        <div className="relative">
                          {e.kind === "design" ? <FusionThumb projectId={place.projectId} versionId={e.versionId} className="aspect-[4/3] w-full" />
                            : <div className="flex aspect-[4/3] w-full items-center justify-center bg-panel2 text-muted"><FileBox className="size-10" /></div>}
                          {e.kind === "design" && <div className="absolute top-2 left-2 rounded-full bg-panel"><LinkChip e={e} /></div>}
                        </div>
                        <div className="space-y-0.5 border-t border-line p-3">
                          <p className="truncate font-medium group-hover:text-accent">{e.name}</p>
                          <p className="truncate text-xs text-muted">{e.version ? `v${e.version} · ` : ""}{e.modifiedAt ? fmtAgo(e.modifiedAt) : ""}{e.modifiedBy ? ` · ${e.modifiedBy}` : ""}</p>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <Card className="overflow-x-auto">
                    <table className="w-full min-w-[560px] text-sm">
                      <thead className="border-b border-line text-left text-xs text-muted">
                        <tr><th className="w-14 p-2"></th><th className="p-2">Name</th><th className="p-2">Version</th><th className="p-2">Modified</th><th className="p-2">By</th><th className="p-2">In the PDM</th></tr>
                      </thead>
                      <tbody>
                        {designs.map((e) => (
                          <tr key={e.id} onClick={() => e.kind === "design" && setOpen(e)} className={cx("border-b border-line last:border-0", e.kind === "design" ? "cursor-pointer hover:bg-panel2" : "opacity-60")}>
                            <td className="p-1.5">{e.kind === "design" ? <FusionThumb projectId={place.projectId} versionId={e.versionId} className="h-10 w-12 rounded" /> : <FileBox className="mx-auto size-5 text-muted" />}</td>
                            <td className="p-2 font-medium">{e.name}</td>
                            <td className="p-2 mono">{e.version ? `v${e.version}` : "—"}</td>
                            <td className="p-2 text-xs text-muted">{e.modifiedAt ? fmtAgo(e.modifiedAt) : ""}</td>
                            <td className="p-2 text-xs text-muted">{e.modifiedBy}</td>
                            <td className="p-2">{e.kind === "design" ? <LinkChip e={e} /> : <span className="text-xs text-muted">Not a design</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </Card>
                ))}
              </>}
            </>
          )}
        {open && place && <DesignDialog place={place} itemId={open.id} title={open.name} onClose={() => setOpen(null)} canImport={!!me.data?.user} />}
      </>}
    </div>
  );
}

// ------------------------------------------------------------------ one design: details and import

export function DesignDialog({ place, itemId, title, onClose, startImport, canImport = true }: {
  place: Place; itemId: string; title: string; onClose: () => void; startImport?: boolean; canImport?: boolean;
}) {
  const d = useQuery({ queryKey: ["fusion", "design", place.projectId, itemId], queryFn: () => get<Detail>(`fusion/projects/${enc(place.projectId)}/items/${enc(itemId)}`) });
  const [importing, setImporting] = useState(!!startImport);
  const nav = useNavigate();
  const isAdmin = !!useMe().data?.user?.isAdmin;
  const x = d.data;
  const link = x?.link;
  const update = !!link && link.visible && link.updatable;
  const blocked = !!link && (!link.visible || !link.updatable);
  const pending = x ? x.versions.filter((v) => !(link?.visible ? link.importedVersions : []).includes(v.version)) : [];
  const noneLeft = !!link && link.visible && pending.length === 0;

  return (
    <Dialog open onClose={onClose} title={importing ? (update ? `Update from Fusion: ${title}` : `Import ${title}`) : title} wide>
      {d.error && <ApiProblem error={d.error} />}
      {!x ? (!d.error && <div className="flex justify-center py-10"><Spinner /></div>) : importing ? (
        <ImportForm detail={x} place={place} update={update} onBack={startImport ? onClose : () => setImporting(false)}
          onDone={(id) => { onClose(); nav({ to: "/items/$itemId", params: { itemId: id } }); }} />
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-[220px_1fr]">
            <FusionThumb projectId={place.projectId} versionId={x.versionId} className="aspect-square w-full rounded-md border border-line" />
            <div className="space-y-3 text-sm">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt className="text-muted">Project</dt><dd>{place.folderPath || place.projectName}</dd>
                <dt className="text-muted">Latest</dt><dd><span className="mono">v{x.version}</span>{x.modifiedAt && <> · {fmtDate(x.modifiedAt)}</>}{x.modifiedBy && <> · {x.modifiedBy}</>}</dd>
                <dt className="text-muted">Created</dt><dd>{x.createdAt ? fmtDate(x.createdAt) : "—"}{x.createdBy && <> · {x.createdBy}</>}</dd>
                <dt className="text-muted">In the PDM</dt>
                <dd>{!link ? "Not imported yet" : !link.visible ? "Imported into a vault you don't have access to"
                  : <span className="flex flex-wrap items-center gap-2"><Link to="/items/$itemId" params={{ itemId: link.itemId }} className="mono font-medium text-accent">{link.number}</Link><span>{link.description}</span><StateChip state={link.state} /><span className="text-muted">v{link.lastVersion} imported</span></span>}</dd>
              </dl>
              {link?.visible && !link.updatable && <p className="rounded-md border border-line bg-panel2 px-3 py-2 text-xs text-muted">{link.number} has moved on from the Fusion 360 state ({link.state.name}), so it can't be updated from Fusion any more.</p>}
              <div className="flex flex-wrap gap-2">
                {x.webUrl && <a href={x.webUrl} target="_blank" rel="noreferrer"><Button><ExternalLink className="size-4" />Open in Fusion</Button></a>}
                {canImport && !blocked && !noneLeft && <Button variant="primary" onClick={() => setImporting(true)}><Upload className="size-4" />{update ? "Update from Fusion" : "Import into the PDM"}</Button>}
                {noneLeft && <span className="self-center text-xs text-muted">Every version is imported.</span>}
              </div>
              {isAdmin && (
                <a href={`/api/fusion/raw?project=${enc(place.projectId)}&item=${enc(itemId)}`} target="_blank" rel="noreferrer" className="inline-block text-xs text-muted hover:text-fg">
                  {x.webUrl ? "Raw Autodesk data" : "No web link from Autodesk: show the raw Autodesk data"}
                </a>
              )}
            </div>
          </div>
          <div>
            <h3 className="mb-2 text-sm font-semibold">Versions</h3>
            <Card className="max-h-72 overflow-y-auto">
              <table className="w-full text-sm">
                <tbody>
                  {x.versions.map((v) => {
                    const imported = link?.visible ? link.importedVersions.includes(v.version) : false;
                    return (
                      <tr key={v.id} className="border-b border-line last:border-0">
                        <td className="mono w-14 p-2">v{v.version}</td>
                        <td className="p-2 text-xs text-muted">{v.modifiedAt ? fmtDate(v.modifiedAt) : ""}</td>
                        <td className="p-2 text-xs text-muted">{v.modifiedBy}</td>
                        <td className="p-2 text-xs">{v.description}</td>
                        <td className="p-2 text-right">{imported && <Chip color={FUSION_COLOR}>imported</Chip>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Card>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent/12 text-xs font-semibold text-accent">{n}</span>
      <div className="min-w-0 flex-1 space-y-2"><p className="text-sm font-medium">{title}</p>{children}</div>
    </div>
  );
}

type Collection = { id: string; name: string; color: string; kind: "catalog" | "project" };

function ImportForm({ detail, place, update, onBack, onDone }: { detail: Detail; place: Place; update: boolean; onBack: () => void; onDone: (itemId: string) => void }) {
  const vaults = useVaults();
  const qc = useQueryClient();
  const link = detail.link && detail.link.visible ? detail.link : null;
  const editable = (vaults.data ?? []).filter((v) => v.role !== "viewer");
  const stored = (() => { try { return localStorage.getItem("vault"); } catch { return null; } })();
  const [vaultId, setVaultId] = useState("");
  const vault = editable.find((v) => v.id === vaultId);
  useEffect(() => { if (!vaultId && editable.length) setVaultId((editable.find((v) => v.id === stored) ?? editable[0]!).id); }, [editable, vaultId, stored]);
  const choices = detail.versions.filter((v) => !(link?.importedVersions ?? []).includes(v.version));
  const [version, setVersion] = useState<number>(choices[0]?.version ?? detail.version ?? 1);
  const [file, setFile] = useState<File | null>(null);
  const [drag, setDrag] = useState(false);
  const [description, setDescription] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const desc = description ?? cleanDescription(detail.name, vault);
  const catalogs = useQuery({ queryKey: ["collections", "catalog"], queryFn: () => get<{ collections: Collection[]; canEdit: boolean }>("collections?kind=catalog"), enabled: !update });
  const projects = useQuery({ queryKey: ["collections", "project"], queryFn: () => get<{ collections: Collection[]; canEdit: boolean }>("collections?kind=project"), enabled: !update });
  const collections = [...(catalogs.data?.canEdit ? catalogs.data.collections : []), ...(projects.data?.canEdit ? projects.data.collections : [])];

  const pick = (f: File | undefined | null) => {
    if (!f) return;
    if (!/\.(step|stp)$/i.test(f.name)) { setErr(new Error(`${f.name} isn't a STEP file: export it from Fusion as STEP (.step or .stp)`)); return; }
    setErr(null); setFile(f);
  };

  const submit = async () => {
    setErr(null);
    if (!file) { setErr(new Error("Add the STEP file you exported from Fusion")); return; }
    if (!update && !vaultId) { setErr(new Error("Choose a vault")); return; }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("version", String(version));
      if (!update) fd.append("description", desc);
      fd.append("comment", comment);
      fd.append("projectName", place.projectName);
      fd.append("folderPath", place.folderPath);
      fd.append("step", file, file.name);
      const qs = new URLSearchParams({ hub: place.hubId, project: place.projectId, item: detail.id, ...(update ? {} : { vault: vaultId }) });
      const r = await api<{ created: boolean; item: { id: string; number: string }; baseline: { label: string } }>("POST", `fusion/import?${qs}`, fd);
      for (const id of tags) {
        try { await post(`collections/${id}/items`, { itemIds: [r.item.id] }); } catch (e) { toastError(e); }
      }
      toast(r.created ? `${r.item.number} created from Fusion v${version}` : `${r.item.number} ${r.baseline.label} added from Fusion v${version}`);
      qc.invalidateQueries({ queryKey: ["fusion"] });
      qc.invalidateQueries({ queryKey: ["items"] });
      qc.invalidateQueries({ queryKey: ["item"] });
      qc.invalidateQueries({ queryKey: ["item-fusion"] });
      onDone(r.item.id);
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };

  return (
    <div className="space-y-5">
      {update && link && <p className="rounded-md border border-line bg-panel2 px-3 py-2 text-sm">Adds a new baseline to <span className="mono font-medium">{link.number}</span> {link.description}. It has v{link.lastVersion} from Fusion.</p>}
      <Step n={1} title="Choose the Fusion version">
        <Select value={version} onChange={(e) => setVersion(Number(e.target.value))} className="w-full sm:w-80">
          {choices.map((v) => <option key={v.id} value={v.version}>v{v.version}{v.version === detail.version ? " (latest)" : ""}{v.modifiedAt ? ` · ${fmtDate(v.modifiedAt)}` : ""}{v.modifiedBy ? ` · ${v.modifiedBy}` : ""}</option>)}
        </Select>
      </Step>
      <Step n={2} title="Export it from Fusion as STEP">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
          <li>Open the design in Fusion{version !== detail.version ? <> and switch to <b>v{version}</b> (Data panel → right-click the design → Versions)</> : null}.</li>
          <li>Choose <b>File → Export…</b></li>
          <li>Set <b>Type</b> to <b>STEP Files (*.stp *.step)</b> and click <b>Export</b>.</li>
        </ol>
        {detail.webUrl && <a href={detail.webUrl} target="_blank" rel="noreferrer"><Button size="sm"><ExternalLink className="size-3.5" />Open in Fusion</Button></a>}
        <p className="text-xs text-muted">If the file you export comes from a different version, pick that version above so the PDM records the right one.</p>
      </Step>
      <Step n={3} title="Add the STEP file">
        <label onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files[0]); }}
          className={cx("flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed px-4 py-6 text-center text-sm transition",
            drag ? "border-accent bg-accent/5" : file ? "border-line bg-panel2" : "border-line hover:border-accent/60")}>
          <input type="file" accept=".step,.stp" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
          {file ? <><span className="font-medium">{file.name}</span><span className="text-xs text-muted">{fmtSize(file.size)} · click or drop to replace</span></>
            : <><Upload className="size-5 text-muted" /><span>Drop the <b>.step</b> file here, or click to choose it</span></>}
        </label>
      </Step>
      <Step n={4} title={update ? "Comment" : "Details"}>
        {!update && <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Vault">
            <Select className="w-full" value={vaultId} onChange={(e) => setVaultId(e.target.value)}>
              {!editable.length && <option value="">No vault you can edit</option>}
              {editable.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </Select>
          </Field>
          <Field label="Description" hint="The next free number is assigned automatically.">
            <Input value={desc} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>}
        <Field label="Comment" hint="Optional. Recorded on the baseline.">
          <Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder={`Imported from Fusion 360: ${detail.name} v${version}`} />
        </Field>
        {!update && collections.length > 0 && (
          // Not a <Field>: that's a <label>, which would pass every click inside it to the first button.
          <div className="space-y-1">
            <span className="text-xs font-medium text-muted">Add to catalogs and projects</span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Add to catalogs and projects">
              {collections.map((c) => {
                const on = tags.includes(c.id);
                return (
                  <button key={c.id} type="button" aria-pressed={on} onClick={() => setTags(on ? tags.filter((t) => t !== c.id) : [...tags, c.id])}
                    className={cx("rounded-full border px-2.5 py-0.5 text-xs font-medium", on ? "" : "border-line text-muted hover:text-fg")}
                    style={on ? { borderColor: c.color + "66", background: c.color + "1f", color: c.color } : undefined}>
                    {c.name}<span className="ml-1 opacity-60">{c.kind === "project" ? "project" : "catalog"}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Step>
      <ErrorText error={err} />
      <div className="flex justify-between gap-2 border-t border-line pt-4">
        <Button onClick={onBack}><ArrowLeft className="size-4" />Back</Button>
        <Button variant="primary" busy={busy} onClick={submit} disabled={!file}><Upload className="size-4" />{update ? "Add baseline" : "Import"}</Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ on the item page

type ItemFusion = {
  hubId: string; projectId: string; lineageId: string; name: string; projectName: string; folderPath: string; webUrl: string | null;
  lastVersion: number; versions: { version: number; label: string; at: string; by: string }[]; latestVersion: number | null; liveError: string | null; updatable: boolean;
};

export function ItemFusionPanel({ itemId, canEdit }: { itemId: string; canEdit: boolean }) {
  const q = useQuery({ queryKey: ["item-fusion", itemId], queryFn: () => get<ItemFusion | null>(`items/${itemId}/fusion`) });
  const [updating, setUpdating] = useState(false);
  const f = q.data;
  if (!f) return null;
  const newer = f.latestVersion !== null && f.latestVersion > f.lastVersion;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-sm" style={{ borderColor: FUSION_COLOR + "55", background: FUSION_COLOR + "0d" }}>
      <Cloud className="size-4 shrink-0" style={{ color: FUSION_COLOR }} />
      <span className="min-w-0">From Fusion 360: <b>{f.name}</b>{(f.folderPath || f.projectName) && <span className="text-muted"> · {f.folderPath || f.projectName}</span>}</span>
      <span className="text-xs text-muted">{f.versions.map((v) => `v${v.version} → ${v.label}`).join(", ")}</span>
      {newer && <Chip color="#f59e0b"><RefreshCw className="size-3" />v{f.latestVersion} in Fusion</Chip>}
      {f.liveError && <span className="text-xs text-muted" title={f.liveError}>Fusion not reachable right now</span>}
      <span className="ml-auto flex gap-2">
        {f.webUrl && <a href={f.webUrl} target="_blank" rel="noreferrer"><Button size="sm"><ExternalLink className="size-3.5" />Open in Fusion</Button></a>}
        {canEdit && f.updatable && !f.liveError && <Button size="sm" variant={newer ? "primary" : "secondary"} onClick={() => setUpdating(true)}><Upload className="size-3.5" />Update from Fusion</Button>}
      </span>
      {updating && <DesignDialog place={{ hubId: f.hubId, projectId: f.projectId, projectName: f.projectName, folderPath: f.folderPath }} itemId={f.lineageId} title={f.name} startImport onClose={() => setUpdating(false)} />}
    </div>
  );
}

// ------------------------------------------------------------------ admin: the Autodesk connection

export function FusionAdminPage() {
  const status = useFusionStatus();
  const qc = useQueryClient();
  const [flash] = useState(() => {
    const p = new URLSearchParams(location.search);
    return { connected: p.get("connected") === "1", error: p.get("error") };
  });
  useEffect(() => { if (flash.connected || flash.error) history.replaceState(null, "", location.pathname); }, [flash]);
  const s = status.data;
  if (status.error) return <ErrorText error={status.error} />;
  if (!s) return <Spinner />;
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader title="Fusion 360" subtitle="Browse your Fusion designs in the PDM and import them from STEP exports." />
      {flash.connected && <p className="rounded-md border border-green-500/30 bg-green-500/10 px-3 py-2 text-sm text-green-600 dark:text-green-400">Autodesk account connected.</p>}
      {flash.error && <ErrorText error={new Error(`Connecting failed: ${flash.error}`)} />}

      <Card className="space-y-3 p-5">
        <h2 className="font-semibold">Autodesk connection</h2>
        {!s.configured ? <p className="text-sm text-muted">Not set up: the server has no <span className="mono">APS_CLIENT_ID</span> and <span className="mono">APS_CLIENT_SECRET</span> yet. Follow the steps below.</p>
          : s.connected ? <p className="text-sm">Connected by <b>{s.connectedBy}</b> on {fmtDate(s.connectedAt)}. Everyone who can sign in to the PDM can browse the designs this account can see.</p>
          : <p className="text-sm text-muted">The keys are set. Connect the Autodesk account that holds your Fusion designs: you'll sign in on Autodesk's site and come back here.</p>}
        {s.configured && (
          <div className="flex flex-wrap gap-2">
            <a href="/api/fusion/connect"><Button variant={s.connected ? "secondary" : "primary"}><PlugZap className="size-4" />{s.connected ? "Connect again" : "Connect Autodesk account"}</Button></a>
            {s.connected && <Button variant="danger" onClick={async () => {
              if (!confirm("Disconnect the Autodesk account? Imported items stay as they are.")) return;
              try { await post("fusion/disconnect"); toast("Disconnected"); qc.invalidateQueries({ queryKey: ["fusion"] }); } catch (e) { toastError(e); }
            }}><Unplug className="size-4" />Disconnect</Button>}
            {s.connected && <Link to={"/fusion" as never}><Button><Cloud className="size-4" />Browse designs</Button></Link>}
          </div>
        )}
        {s.connected && <p className="text-xs text-muted">Autodesk ends the connection if it isn't used for about two weeks; if that happens, connect again here.</p>}
      </Card>

      <Card className="space-y-4 p-5">
        <h2 className="font-semibold">Setting it up</h2>
        <Step n={1} title="Register an app with Autodesk">
          <p className="text-sm text-muted">At <a href="https://aps.autodesk.com/myapps" target="_blank" rel="noreferrer" className="text-accent">aps.autodesk.com/myapps</a>, sign in with the Autodesk account you use for Fusion and click <b>Create application</b>. Pick <b>Traditional Web App</b>; if it asks for APIs, tick <b>Data Management API</b>.</p>
        </Step>
        <Step n={2} title="Add this callback URL to the app">
          {s.callbackUrl && <CopyText text={s.callbackUrl} />}
          <p className="text-xs text-muted">It must match exactly. It's built from the address you opened the PDM with; if you use a different address (e.g. an https one through a proxy), set <span className="mono">APS_CALLBACK_URL</span> on the server to the address you registered.</p>
        </Step>
        <Step n={3} title="Give the keys to the server">
          <p className="text-sm text-muted">In Portainer, add two environment variables to the stack (app container) and redeploy:</p>
          <pre className="mono rounded-md bg-panel2 p-3 text-xs">APS_CLIENT_ID=&lt;Client ID&gt;{"\n"}APS_CLIENT_SECRET=&lt;Client Secret&gt;</pre>
        </Step>
        <Step n={4} title="Connect">
          <p className="text-sm text-muted">Come back to this page and click <b>Connect Autodesk account</b>.</p>
        </Step>
      </Card>

      <Card className="space-y-2 p-5 text-sm">
        <h2 className="font-semibold">How importing works</h2>
        <p className="text-muted">The PDM only reads from Fusion. In <b>Fusion 360</b> (sidebar) you browse projects and designs; to bring one in, export it from Fusion as STEP and drop the file into the import dialog. The design becomes a new part in the vault's <b>Fusion 360</b> lifecycle state, with Autodesk's preview as its picture and the 3D view made from the STEP.</p>
        <p className="text-muted">Importing a newer version later adds a baseline to the same part, as long as it is still in the Fusion 360 state. The state is set per vault in <Link to="/admin/vaults" className="text-accent">Vaults</Link> → lifecycle (<b>Fusion imports</b>).</p>
      </Card>
    </div>
  );
}
