import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { settingsSchema } from "../config/index.js";
import { createApp } from "./app.js";
import { Usage } from "./usage.js";

test("Scholar discovery, paper results, errors and page caching through MCP", async (t) => {
  const original = fetch;
  const titleAtLimit = "A".repeat(200);
  const requests: Record<string, unknown>[] = [];
  const usage = t.mock.method(Usage.prototype, "record", () => {});
  const citation = {
    title: "Citation only",
    publicationInfo: "A Author - Journal",
    year: 2021,
    citedBy: 0,
  };
  const paper = {
    title: "Linked paper",
    link: "https://example.org/paper",
    snippet: "Summary",
    citedBy: 30,
    versions: 2,
    pdfUrl: "https://example.org/paper.pdf",
    htmlUrl: "https://example.org/full",
    id: "A1",
    clusterId: "12345678901234567890",
  };
  t.mock.method(
    globalThis,
    "fetch",
    (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url) === "https://google.serper.dev/search")
        return Promise.resolve(
          Response.json({ organic: [{ title: "Web page", link: paper.link }] }),
        );
      if (String(url) !== "https://google.serper.dev/scholar")
        return original(url, init);
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init.headers).get("X-API-KEY"), "test-key");
      const payload = JSON.parse(String(init.body));
      requests.push(payload);
      if (payload.q === "rejected")
        return Promise.resolve(Response.json({}, { status: 403 }));
      return Promise.resolve(
        Response.json({
          organic: [
            { ...citation, link: "javascript:void(0)" },
            paper,
            { title: titleAtLimit + "B" },
          ],
          credits: 1,
        }),
      );
    },
  );
  const outputDirectory = mkdtempSync(join(tmpdir(), "scholar-test-"));
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }));
  const token = "a".repeat(40);
  const settings = settingsSchema.parse({
    token,
    outputDirectory,
    searchGl: "gb",
    searchHl: "en",
    serperBurstCapacity: 20,
    serperRequestsPerMinute: 6000,
  });
  const server = createApp({
    ...settings,
    serperKey: "test-key",
    scrapflyKey: undefined,
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const client = new Client({ name: "scholar-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${address.port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
    ),
  );
  t.after(() => client.close());
  const scholar = async (args: Record<string, unknown>) => {
    const result = await client.callTool({
      name: "search_scholar",
      arguments: args,
    });
    return {
      ...result,
      structuredContent: result.structuredContent as Record<string, unknown>,
    };
  };
  assert(
    (await client.listTools()).tools.some(
      (tool) =>
        tool.name === "search_scholar" && tool.annotations?.readOnlyHint,
    ),
  );
  const web = await client.callTool({
    name: "search",
    arguments: { q: "papers" },
  });
  assert.equal(web.isError, undefined);
  const first = await scholar({ q: "papers", limit: 1 });
  assert.deepEqual(first.structuredContent, { results: [citation], page: 1 });
  assert.deepEqual(requests, [{ q: "papers", page: 1, gl: "gb", hl: "en" }]);
  const repeat = await scholar({ query: " papers ", limit: 3 });
  const { link, ...metadata } = paper;
  assert.deepEqual(repeat.structuredContent?.results, [
    citation,
    { ...metadata, url: link },
    { title: titleAtLimit },
  ]);
  assert.equal(repeat.structuredContent?.cached, true);
  assert.equal(typeof repeat.structuredContent?.cached_at, "string");
  assert.equal(requests.length, 1);
  await scholar({ q: "papers", page: 2 });
  await scholar({ q: "papers", fresh: true });
  assert.deepEqual(
    requests.map((r) => r.page),
    [1, 2, 1],
  );
  const locale = { page: 1, gl: "gb", hl: "en" };
  const cases = [
    [
      { q: "papers", sort: "recent", reviews_only: true },
      { q: "papers", scisbd: 2, as_rr: 1 },
    ],
    [
      { q: "papers", sort: "recent" },
      { q: "papers", scisbd: 2 },
    ],
    [
      { q: "papers", year_from: 2020 },
      { q: "papers", as_ylo: 2020 },
    ],
    [
      { q: "papers", year_to: 2024 },
      { q: "papers", as_yhi: 2024 },
    ],
    [
      { q: "papers", reviews_only: true },
      { q: "papers", as_rr: 1 },
    ],
    [
      { q: "papers", year_from: 2020, year_to: 2020, reviews_only: true },
      { q: "papers", as_ylo: 2020, as_yhi: 2020, as_rr: 1 },
    ],
    [{ cites: paper.clusterId }, { cites: paper.clusterId }],
    [
      { cites: paper.clusterId, sort: "recent" },
      { cites: paper.clusterId, scisbd: 2 },
    ],
    [
      { cites: paper.clusterId, year_from: 2020 },
      { cites: paper.clusterId, as_ylo: 2020 },
    ],
  ] as const;
  for (const [args, expected] of cases) {
    const before: number = requests.length;
    const filtered = await scholar(args);
    assert.equal(filtered.isError, undefined);
    if ("cites" in args)
      assert.match(
        JSON.stringify(filtered.content),
        new RegExp(paper.clusterId),
      );
    assert.equal(requests.length, before + 1);
    assert.deepEqual(requests.at(-1), { ...locale, ...expected });
    const cached = await scholar({ ...args, limit: 1 });
    assert.equal(cached.structuredContent.cached, true);
    assert.equal(requests.length, before + 1);
  }
  const unfiltered = await scholar({
    q: "papers",
    reviews_only: false,
    sort: "relevance",
  });
  assert.equal(unfiltered.structuredContent.cached, true);
  const beforeInvalid = requests.length;
  for (const args of [
    {},
    { year_from: 2020 },
    { q: "a", year_from: 2020, year_to: 2019 },
    { q: "a", year_to: 2024.5 },
    { q: "a", reviews_only: "true" },
    { q: "a", sort: "popular" },
    { q: "a", sort: "recent", year_from: 2020 },
    { cites: paper.clusterId, sort: "recent", year_to: 2020 },
    { cites: 123 },
    { cites: "not-a-cluster" },
    { cites: paper.clusterId, q: "a" },
    { cites: paper.clusterId, query: "b" },
    { q: "a", query: "b" },
    { q: "a", limit: 11 },
    { q: "a", page: 0 },
    { q: "a", site: "example.org" },
  ]) {
    const invalid = await scholar(args);
    assert.equal(invalid.structuredContent?.code, "input");
    assert.match(JSON.stringify(invalid.content), /Google Scholar results/);
  }
  assert.equal(requests.length, beforeInvalid);
  const rejected = await scholar({ q: "rejected" });
  assert.equal(rejected.structuredContent?.code, "provider_auth");
  assert.match(JSON.stringify(rejected.content), /Google Scholar results/);
  assert.equal(requests.length, beforeInvalid + 1);
  assert.equal(usage.mock.callCount(), requests.length + 1);
});
