import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { messages } from "../config/messages.js";
import { registerBrowser } from "./browser.js";
import { registerScrape } from "./scrape.js";
import { OutputFiles } from "./output-files.js";

test("DNS errors reach scrape, batch and browser clients and join to detailed DNS events", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-dns-"));
  const file = join(dir, "tools.jsonl");
  const prior = process.env.MCP_STATS_LOG;
  process.env.MCP_STATS_LOG = file;
  t.after(() => {
    if (prior === undefined) delete process.env.MCP_STATS_LOG;
    else process.env.MCP_STATS_LOG = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const failed = async () => {
    throw Object.assign(new Error(), { code: "ENOTFOUND" });
  };
  t.mock.method(Resolver.prototype, "resolve4", failed);
  t.mock.method(Resolver.prototype, "resolve6", failed);
  t.mock.method(Resolver.prototype, "getServers", () => ["192.0.2.10"]);
  const server = new McpServer({ name: "test", version: "1" });
  const files = new OutputFiles(dir);
  const trap = t.mock.fn(async () => assert.fail("provider called"));
  registerScrape(server, [{ name: "fixture", scrape: trap }], files);
  const closeBrowser = registerBrowser(server, [{ open: trap }], files);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await closeBrowser();
    await server.close();
  });
  const url = "https://missing.domain.org/private?token=keep-out-of-dns-log";
  for (const [name, args] of [
    ["scrape", { url }],
    ["scrape_batch", { urls: [url] }],
    ["browser", { command: { action: "navigate", url } }],
  ] as const) {
    const response = await client.callTool({ name, arguments: args });
    const payload = JSON.stringify(response.structuredContent);
    assert(payload.includes(messages.input.dnsMissing));
    assert(!payload.includes("192.0.2.10"));
    assert(!payload.includes("ENOTFOUND"));
  }
  // A public answer can arrive after the client has already cancelled the tool.
  let started!: () => void;
  let finish!: (addresses: string[]) => void;
  const enteredDns = new Promise<void>((resolve) => {
    started = resolve;
  });
  const delayedAnswer = new Promise<string[]>((resolve) => {
    finish = resolve;
  });
  t.mock.method(Resolver.prototype, "resolve4", () => {
    started();
    return delayedAnswer;
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(
    client.callTool(
      { name: "scrape", arguments: { url } },
      { signal: controller.signal },
    ),
  );
  await enteredDns;
  controller.abort();
  await cancelled;
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish(["1.1.1.1"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(trap.mock.callCount(), 0);
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const failures = rows.filter((r) => r.errorCode === "dns" && !r.event);
  assert.equal(failures.length, 3);
  for (const row of failures) {
    assert.equal(row.attempts, 0);
    assert.equal(row.httpAttempts, 0);
    assert.equal(row.errorReason, "A=ENOTFOUND AAAA=ENOTFOUND");
    const [event] = rows.filter(
      (r) =>
        r.event === "dns" &&
        r.requestId === row.requestId &&
        r.itemIndex === row.itemIndex,
    );
    assert.equal(event.outcome, "failed");
    assert.equal(event.tool, row.tool);
    assert.equal(event.host, "missing.domain.org");
    assert.equal(event.runId, row.runId);
    assert.deepEqual(event.rounds[0].servers, ["192.0.2.10"]);
    assert(!JSON.stringify(event).includes("/private"));
  }
});
