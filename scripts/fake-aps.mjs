// A fake Autodesk Platform Services (APS) for working on the Fusion 360 pages without an Autodesk account.
// Run: node scripts/fake-aps.mjs   (PORT=4555 by default), then start the API with
// APS_BASE_URL=http://127.0.0.1:4555 APS_CLIENT_ID=x APS_CLIENT_SECRET=y. Connect from Admin → Fusion 360: it signs in at once.
import http from "node:http";
import zlib from "node:zlib";
const PORT = Number(process.env.PORT || 4555);
const BASE = `http://127.0.0.1:${PORT}`;

function png(w, h, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const inside = Math.abs(x - w / 2) < w / 4 && Math.abs(y - h / 2) < h / 5;
    const o = y * (w * 3 + 1) + 1 + x * 3;
    raw[o] = inside ? rgb[0] : 245; raw[o + 1] = inside ? rgb[1] : 245; raw[o + 2] = inside ? rgb[2] : 245;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const designs = {
  "urn:d:bracket": { name: "Motor Bracket", tip: 4, color: [20, 184, 166], folder: "urn:f:root" },
  "urn:d:shaft": { name: "Drive Shaft Ø8", tip: 2, color: [59, 130, 246], folder: "urn:f:root" },
  "urn:d:cover": { name: "Gearbox Cover [rev B]", tip: 7, color: [234, 88, 12], folder: "urn:f:root" },
  "urn:d:clamp": { name: "Cable Clamp", tip: 1, color: [139, 92, 246], folder: "urn:f:fixtures" },
};
const folders = { "urn:f:root": "Robot Arm", "urn:f:fixtures": "Fixtures" };
const ver = (id, n) => `${id.replace("urn:d:", "urn:v:")}?version=${n}`;
const people = ["Andrea", "Sam", "Andrea", "Kim"];
function versionJson(id, n) {
  const d = designs[id];
  const t = new Date(Date.UTC(2026, 9, 1 + n * 5, 9 + n)).toISOString();
  return { type: "versions", id: ver(id, n), attributes: { name: d.name, displayName: d.name, versionNumber: n, createTime: t, createUserName: people[n % 4], lastModifiedTime: t, lastModifiedUserName: people[n % 4], fileType: "f3d", extension: { type: "versions:autodesk.fusion360:Design" } },
    relationships: { thumbnails: { meta: { link: { href: `${BASE}/modelderivative/v2/designdata/${Buffer.from(ver(id, n)).toString("base64url")}/thumbnail` } } } } };
}
function itemJson(id) {
  const d = designs[id];
  return { type: "items", id, attributes: { displayName: d.name, createTime: "2026-10-02T09:00:00Z", createUserName: "Andrea", lastModifiedTime: versionJson(id, d.tip).attributes.lastModifiedTime, lastModifiedUserName: "Andrea", extension: { type: "items:autodesk.fusion360:Design" } },
    relationships: { tip: { data: { type: "versions", id: ver(id, d.tip) } }, parent: { data: { id: d.folder } } }, links: { webView: { href: `https://example.autodesk360.com/g/data/${encodeURIComponent(id)}` } } };
}

http.createServer((req, res) => {
  const url = new URL(req.url, BASE);
  const p = decodeURIComponent(url.pathname);
  const send = (s, b, type = "application/json") => { res.writeHead(s, { "content-type": type }); res.end(Buffer.isBuffer(b) ? b : JSON.stringify(b)); };
  console.log(req.method, p + url.search);
  if (p === "/authentication/v2/authorize") {
    // Pretend the user signed in and allowed access.
    const to = new URL(url.searchParams.get("redirect_uri"));
    to.searchParams.set("code", "good-code"); to.searchParams.set("state", url.searchParams.get("state"));
    res.writeHead(302, { location: to.toString() }); return res.end();
  }
  if (p === "/authentication/v2/token") return send(200, { access_token: "tok", refresh_token: "ref", expires_in: 3600 });
  if (p === "/project/v1/hubs") return send(200, { data: [{ type: "hubs", id: "h1", attributes: { name: "Andrea's Team", region: "EMEA", extension: { type: "hubs:autodesk.core:Hub" } } }] });
  if (p === "/project/v1/hubs/h1/projects") return send(200, { data: [
    { id: "p1", attributes: { name: "Robot Arm" }, relationships: { rootFolder: { data: { id: "urn:f:root" } } } },
    { id: "p2", attributes: { name: "Bench Power Supply" }, relationships: { rootFolder: { data: { id: "urn:f:empty" } } } },
    { id: "p3", attributes: { name: "Camera Slider" }, relationships: { rootFolder: { data: { id: "urn:f:empty" } } } },
  ] });
  const fm = p.match(/^\/data\/v1\/projects\/p\d\/folders\/(.+)\/contents$/);
  if (fm) {
    const fid = fm[1];
    const items = Object.keys(designs).filter((k) => designs[k].folder === fid);
    const data = [...items.map(itemJson), ...(fid === "urn:f:root" ? [{ type: "folders", id: "urn:f:fixtures", attributes: { name: "Fixtures", displayName: "Fixtures" } },
      { type: "items", id: "urn:d:pdf", attributes: { displayName: "Datasheet.pdf", extension: { type: "items:autodesk.core:File" } }, relationships: { tip: { data: { id: "urn:v:pdf" } } } }] : [])];
    return send(200, { data, included: items.map((k) => versionJson(k, designs[k].tip)) });
  }
  const im = p.match(/^\/data\/v1\/projects\/p\d\/items\/(.+?)(\/versions)?$/);
  if (im && designs[im[1]]) {
    const id = im[1];
    if (im[2]) return send(200, { data: Array.from({ length: designs[id].tip }, (_, i) => versionJson(id, designs[id].tip - i)) });
    return send(200, { data: itemJson(id), included: [versionJson(id, designs[id].tip)] });
  }
  const vm = p.match(/^\/data\/v1\/projects\/p\d\/versions\/urn:v:(\w+)\?version=(\d+)$/);
  if (vm) return send(200, { data: versionJson(`urn:d:${vm[1]}`, Number(vm[2])) });
  const tm = p.match(/^\/modelderivative\/v2\/designdata\/(.+)\/thumbnail$/);
  if (tm) {
    const v = Buffer.from(tm[1], "base64url").toString();
    const d = designs[v.split("?")[0].replace("urn:v:", "urn:d:")];
    return d ? send(200, png(200, 200, d.color), "image/png") : send(404, {});
  }
  send(404, { errors: [{ detail: "unknown " + p }] });
}).listen(PORT, "127.0.0.1", () => console.log("mock APS on", BASE));
