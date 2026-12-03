// "Test" next to Save: plain reasons for the usual failures, and a tiny request through the selected provider.
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const el = () => ({ textContent: "", className: "", title: "", disabled: false, addEventListener() {} });
const nodes = { connTestStatus: el(), testConnBtn: el() };
const context = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, performance,
  localStorage: { getItem() { return null; }, setItem() {} },
  document: { addEventListener() {}, getElementById: id => nodes[id] || null, querySelector() { return null; }, querySelectorAll() { return []; } },
  window: {}, Blob: class {}, File: class {},
  fetch() { throw new Error("Network disabled"); },
};
vm.createContext(context);
vm.runInContext(readFileSync(new URL("../app.js", import.meta.url), "utf8"), context);
const d = context.describeConnectionError;
assert.equal(d("OpenAI HTTP 401: Incorrect API key provided"), "the key or token was rejected");
assert.match(d("OpenAI HTTP 404: The model `gpt-9` does not exist"), /not available/);
assert.equal(d("OpenAI HTTP 429: insufficient_quota"), "quota or rate limit reached");
assert.match(d("TypeError: Failed to fetch"), /no connection/);
assert.equal(d("Missing OpenAI API key. Save it in the header."), "save a key first");

// no credentials: says what to do, sends nothing
vm.runInContext(`state.llmProvider = "openai"; state.apiKey = "";`, context);
await context.testConnection();
assert.match(nodes.connTestStatus.textContent, /save a key first/);

// a working key: one tiny request, a tick with the time
vm.runInContext(`state.apiKey = "sk-test"; state.model = "gpt-test";
  fetch = async (url, init) => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"ok": true}' } }] }) });`, context);
await context.testConnection();
assert.match(nodes.connTestStatus.textContent, /^✓ OpenAI gpt-test works/);
assert.match(nodes.connTestStatus.className, /emerald/);

// a rejected key: a cross and the plain reason
vm.runInContext(`fetch = async () => ({ ok: false, status: 401, text: async () => "Incorrect API key provided" });`, context);
await context.testConnection();
assert.equal(nodes.connTestStatus.textContent, "✕ the key or token was rejected");
assert.match(d("Microsoft Graph failed while creating the Copilot conversation, before ..."), /POST https:\/\/graph.microsoft.com\/beta\/copilot\/conversations/);
assert.match(d("The conversation was created, but Microsoft Graph denied the chat action."), /chat was denied/);
console.log("connection test passed");
