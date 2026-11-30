// Downloads live Cloudflare files listed in cloudflare/pull.txt into the repo.
// Read-only on Cloudflare (GET requests only). Called by cloudflare-pull.yml.
//   kv/<NAMESPACE>/<key>.<ext> -> cloudflare/kv/<NAMESPACE>/<key>.<ext>
//   workers/<name>.js          -> cloudflare/workers/<name>.js
import fs from "node:fs";
import path from "node:path";

const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
if (!TOKEN) throw new Error("CLOUDFLARE_API_TOKEN secret is missing");
const API = "https://api.cloudflare.com/client/v4";
const H = { Authorization: `Bearer ${TOKEN}` };
const get = (url) => fetch(API + url, { headers: H });
async function getJson(url) {
  const r = await get(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error(`${url}: HTTP ${r.status} ${JSON.stringify(j.errors || j)}`);
  return j.result;
}

let ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!ACCOUNT) ACCOUNT = (await getJson("/accounts"))[0].id;

const lines = fs.readFileSync("cloudflare/pull.txt", "utf8").split("\n")
  .map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
let ns = null;

for (const p of lines) {
  const parts = p.split("/");
  const out = path.join("cloudflare", p);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (parts[0] === "kv" && parts.length === 3) {
    ns ??= await getJson(`/accounts/${ACCOUNT}/storage/kv/namespaces?per_page=100`);
    const n = ns.find((x) => x.title === parts[1]);
    if (!n) throw new Error(`KV namespace "${parts[1]}" not found`);
    const key = parts[2].replace(/\.[^.]+$/, "");
    const r = await get(`/accounts/${ACCOUNT}/storage/kv/namespaces/${n.id}/values/${encodeURIComponent(key)}`);
    if (!r.ok) throw new Error(`KV ${parts[1]}/${key}: HTTP ${r.status}`);
    fs.writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    console.log(`✅ pulled KV ${parts[1]}/${key}`);
  } else if (parts[0] === "workers" && parts.length === 2) {
    const name = parts[1].replace(/\.js$/, "");
    const r = await get(`/accounts/${ACCOUNT}/workers/scripts/${name}/content/v2`);
    if (!r.ok) throw new Error(`Worker ${name}: HTTP ${r.status}`);
    fs.writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    console.log(`✅ pulled Worker ${name}`);
  } else {
    throw new Error(`Unrecognised line in pull.txt: ${p}`);
  }
}
