import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { test, type TestContext } from "node:test";
import { messages } from "../config/messages.js";
import { TargetDns } from "./target-dns.js";

type Reply = string | string[];
const publicV4 = ["1.1.1.1"];
const publicV6 = ["2606:4700:4700::1111"];

function fixture(
  t: TestContext,
  answer: (id: number, family: "A" | "AAAA") => Reply,
  servers: (id: number) => string[] = () => ["192.0.2.1"],
) {
  const instances: Resolver[] = [];
  const calls: number[] = [];
  t.mock.method(Resolver.prototype, "getServers", function (this: Resolver) {
    instances.push(this);
    return servers(instances.length);
  });
  for (const [method, family] of [
    ["resolve4", "A"],
    ["resolve6", "AAAA"],
  ] as const) {
    t.mock.method(
      Resolver.prototype,
      method,
      async function (this: Resolver, host: string) {
        assert(host.endsWith("."));
        const id = instances.indexOf(this) + 1;
        calls.push(id);
        const reply = answer(id, family);
        if (typeof reply === "string")
          throw Object.assign(new Error("DNS error"), { code: reply });
        return reply;
      },
    );
  }
  const previousLog = process.env.MCP_STATS_LOG;
  delete process.env.MCP_STATS_LOG;
  t.after(() => {
    if (previousLog !== undefined) process.env.MCP_STATS_LOG = previousLog;
  });
  const logger = t.mock.method(console, "log", () => {});
  const dns = new TargetDns();
  return {
    instances,
    calls,
    validate: (host = "target.org", signal?: AbortSignal) =>
      dns.validate(host, "scrape", signal),
    events: () => logger.mock.calls.map((c) => JSON.parse(c.arguments[0])),
  };
}

test("simultaneous failures reuse one replacement and subsequent validations stay healthy", async (t) => {
  const f = fixture(t, (id, family) =>
    id === 1 ? "ECONNREFUSED" : family === "A" ? publicV4 : "ENODATA",
  );
  await Promise.all([f.validate("one.org"), f.validate("two.org")]);
  await f.validate("three.org");
  assert.equal(f.instances.length, 2);
  assert.deepEqual(f.calls, [1, 1, 1, 1, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(
    f
      .events()
      .map((e) => [
        e.outcome,
        ...e.rounds.map((r: { A: string | number }) => r.A),
      ]),
    [
      ["recovered", "ECONNREFUSED", 1],
      ["recovered", "ECONNREFUSED", 1],
    ],
  );
});

test("age is bounded during continuous use, after idle and across clock rollback", async (t) => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const f = fixture(
    t,
    (_id, family) => (family === "A" ? "ENODATA" : publicV6),
    (id) => [`192.0.2.${id}`],
  );
  for (now of [100_000, 150_000, 159_999, 160_000, 340_000, 10_000])
    await f.validate();
  assert.deepEqual(f.calls, [1, 1, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4]);
  assert.deepEqual(
    f.events().map((e) => [e.outcome, e.previousServers, e.servers]),
    [1, 2, 3].map((id) => [
      "refreshed",
      [`192.0.2.${id}`],
      [`192.0.2.${id + 1}`],
    ]),
  );
});

test("a change in configured server priority recovers from a stale negative", async (t) => {
  const f = fixture(
    t,
    (id, family) => (id === 1 ? "ENOTFOUND" : family === "A" ? publicV4 : []),
    (id) =>
      id === 1 ? ["192.0.2.1", "192.0.2.2"] : ["192.0.2.2", "192.0.2.1"],
  );
  await f.validate();
  assert.deepEqual(f.calls, [1, 1, 2, 2]);
  assert.equal(f.events()[0].outcome, "recovered");
});

for (const [reply, reason] of [
  ["ENODATA", messages.input.dnsEmpty],
  ["ENOTFOUND", messages.input.dnsMissing],
] as const) {
  test(`${reply} with matching configuration finishes with one DNS round`, async (t) => {
    const f = fixture(t, () => reply);
    await assert.rejects(f.validate(), { code: "dns", message: reason });
    assert.deepEqual(f.calls, [1, 1]);
    assert.equal(f.events()[0].rounds[0].AAAA, reply);
  });
}

for (const privateRound of [1, 2]) {
  test(`a nonpublic answer on round ${privateRound} is terminal even with a sibling error`, async (t) => {
    const f = fixture(t, (id, family) =>
      family === "A"
        ? "ESERVFAIL"
        : id === privateRound
          ? [...publicV6, "::1"]
          : publicV6,
    );
    await assert.rejects(f.validate(), { code: "unsafe_url" });
    assert.equal(f.calls.length, 2 * privateRound);
  });
}

test("persistent partial failure never authorizes the public address from the other family", async (t) => {
  const f = fixture(t, (id, family) =>
    family === "A" ? publicV4 : id === 1 ? "ETIMEOUT" : "ESERVFAIL",
  );
  await assert.rejects(f.validate(), {
    code: "dns",
    message: messages.input.dns,
  });
  assert.deepEqual(
    f.events()[0].rounds.map((r: { A: number; AAAA: string }) => [r.A, r.AAAA]),
    [
      [1, "ETIMEOUT"],
      [1, "ESERVFAIL"],
    ],
  );
});

test("cancellation during DNS prevents the recovery query", async (t) => {
  const controller = new AbortController();
  const f = fixture(t, () => {
    controller.abort();
    return "ETIMEOUT";
  });
  await assert.rejects(f.validate("target.org", controller.signal), {
    name: "AbortError",
  });
  assert.equal(f.instances.length, 1);
});

test("a configuration read failure is logged as a DNS setup failure", async (t) => {
  const f = fixture(
    t,
    () => publicV4,
    () => {
      throw Object.assign(new Error(), { code: "EFILE" });
    },
  );
  await assert.rejects(f.validate(), { code: "dns" });
  assert.equal(f.events()[0].setupError, "EFILE");
  assert.deepEqual(f.calls, []);
});
