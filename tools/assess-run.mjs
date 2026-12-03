#!/usr/bin/env node
// Assess & test without the browser: the same assess.js code against any OpenAI-compatible model server.
//
//   node tools/assess-run.mjs generate --export trialschema.json --endpoint http://host:port --model M \
//        [--criteria TRIAL/CRIT,...] [--risk high,medium] [--per-criterion 6] [--visit 2026-11-16] [--language Dutch] \
//        [--extra-body '{"reasoning_effort":"none"}'] [--writer-extra-body JSON] [--concurrency 2] [--out testpack.json]
//   node tools/assess-run.mjs fix --export trialschema.json --pack testpack.json --results testresults.json \
//        --endpoint ... --model ... [--out proposals.json] [--apply trialschema_proposed.json]
//
// Answers are kept in --cache (default <out>.cache/), so a rerun resumes without repeating calls. Only criterion text
// and synthetic cases are sent. The key comes from OPENAI_API_KEY when the server needs one.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import http from "node:http";
import https from "node:https";

const here = dirname(fileURLToPath(import.meta.url));
const ctx = { console };
vm.createContext(ctx);
vm.runInContext(readFileSync(join(here, "..", "assess.js"), "utf8"), ctx);
const A = ctx.TrialSchemaAssess;
const prompts = JSON.parse(readFileSync(join(here, "..", "prompts", "assess-prompts.json"), "utf8"));

const [cmd, ...rest] = process.argv.slice(2);
const opt = {};
for (let i = 0; i < rest.length; i += 2) opt[rest[i].replace(/^--/, "")] = rest[i + 1];
if (!["generate", "fix"].includes(cmd) || !opt.export || !opt.endpoint || !opt.model) {
  console.error("usage: assess-run.mjs generate|fix --export FILE --endpoint URL --model M [...]");
  process.exit(2);
}
const out = opt.out || (cmd === "generate" ? "testpack.json" : "proposals.json");
const cache = opt.cache || `${out}.cache`;
mkdirSync(cache, { recursive: true });
const extra = opt["extra-body"] ? JSON.parse(opt["extra-body"]) : {};
const writerExtra = opt["writer-extra-body"] ? JSON.parse(opt["writer-extra-body"]) : null;
let calls = 0;

function parseJson(text) {
  const t = String(text || "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const s = t.indexOf("{"), e = t.lastIndexOf("}");
  if (s >= 0 && e > s) { try { return JSON.parse(t.slice(s, e + 1)); } catch { /* ignore */ } }
  return null;
}

// node:http instead of fetch: fetch gives up after 5 minutes without response headers, and a reasoning model on a
// small GPU can think longer than that before it answers.
function postJson(url, body, timeoutMs = 1800000) {
  const u = new URL(url), data = JSON.stringify(body);
  const lib = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data),
      ...(process.env.OPENAI_API_KEY ? { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` } : {}) } }, res => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", c => { buf += c; });
      res.on("end", () => {
        if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}: ${buf.slice(0, 200)}`));
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error(`unparsable response: ${buf.slice(0, 120)}`)); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(data);
  });
}

async function ask({ system, user, task }) {
  const file = join(cache, `${task.replace(/[^A-Za-z0-9_.-]+/g, "_")}.json`);
  if (existsSync(file)) return parseJson(readFileSync(file, "utf8"));
  const base = opt.endpoint.replace(/\/+$/, "").replace(/\/v1$/, "");
  const body = { model: opt.model, messages: [{ role: "system", content: system }, { role: "user", content: user }],
    response_format: { type: "json_object" }, max_tokens: 6000,
    ...((task.startsWith("write") && writerExtra) ? writerExtra : extra) };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const text = (await postJson(`${base}/v1/chat/completions`, body)).choices?.[0]?.message?.content || "";
      calls++;
      writeFileSync(file, text);
      return parseJson(text);
    } catch (e) {
      if (attempt === 3) { console.error(`  ${task}: ${e.message}`); return null; }
    }
  }
}

const progress = p => process.stderr.write(`\r${new Date().toTimeString().slice(0, 8)}  ${p.step} ${p.done}/${p.total}      `);
const envelope = JSON.parse(readFileSync(opt.export, "utf8"));
const concurrency = +(opt.concurrency || 2);

if (cmd === "generate") {
  const pack = await A.generateTests(envelope, ask, prompts, {
    only: opt.criteria ? opt.criteria.split(",").map(s => s.trim()) : null,
    risks: (opt.risk || "high").split(","), perCriterion: +(opt["per-criterion"] || 6), visitDate: opt.visit || "2026-11-16",
    language: opt.language || "Dutch", concurrency, onProgress: progress, model: opt.model });
  writeFileSync(out, JSON.stringify(pack, null, 1));
  process.stderr.write("\n");
  console.log(`test pack: ${pack.cases.length} cases kept, ${pack.dropped.length} dropped, ${pack.plan.length} criteria, `
    + `${calls} model calls → ${out}`);
} else {
  const pack = JSON.parse(readFileSync(opt.pack, "utf8"));
  const results = JSON.parse(readFileSync(opt.results, "utf8"));
  const props = await A.proposeFixes(envelope, pack, results, ask, prompts, { concurrency, onProgress: progress });
  writeFileSync(out, JSON.stringify({ format: "trialschema.proposals", generated_at: new Date().toISOString(), proposals: props }, null, 1));
  process.stderr.write("\n");
  for (const p of props) console.log(`${p.key}: ${p.action}${p.reason ? ` — ${p.reason}` : ""}`);
  if (opt.apply) {
    let env = envelope;
    for (const p of props.filter(x => x.action === "wording")) env = A.applyEntry(env, p.key, p.entry);
    writeFileSync(opt.apply, JSON.stringify(env, null, 1));
    console.log(`applied ${props.filter(x => x.action === "wording").length} proposal(s) → ${opt.apply}`);
  }
}
