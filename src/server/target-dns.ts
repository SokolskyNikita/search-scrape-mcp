import { Resolver } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { messages } from "../config/messages.js";
import type { HostAccess } from "../config/host-rules.js";
import { AppError } from "./error.js";
import { writeDnsEvent, type DnsRound } from "./stats.js";

const globalV6 = ipaddr.parseCIDR("2000::/3");
const specialV4 = ["192.0.0.0/24", "192.88.99.0/24"].map((cidr) =>
  ipaddr.IPv4.parseCIDR(cidr),
);

export function publicIp(value: string): boolean {
  const ip = ipaddr.parse(value);
  if (ip.range() !== "unicast") return false;
  if (ip instanceof ipaddr.IPv4)
    return !specialV4.some((cidr) => ip.match(cidr));
  return ip.match(globalV6);
}

const maxAgeMs = 60_000;
type Generation = { resolver: Resolver; created: number; servers: string[] };

function errorCode(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  )
    return error.code;
  return "UNKNOWN";
}

async function query(generation: Generation, host: string) {
  const start = performance.now();
  const { resolver, servers, created } = generation;
  const answers = await Promise.allSettled([
    resolver.resolve4(host),
    resolver.resolve6(host),
  ]);
  const outcome = (answer: PromiseSettledResult<string[]>) =>
    answer.status === "fulfilled"
      ? answer.value.length
      : errorCode(answer.reason);
  const round: DnsRound = {
    servers,
    resolverAgeMs: Math.max(0, Date.now() - created),
    durationMs: Math.round(performance.now() - start),
    A: outcome(answers[0]),
    AAAA: outcome(answers[1]),
  };
  const addresses = answers.flatMap((answer) =>
    answer.status === "fulfilled" ? answer.value : [],
  );
  const incomplete = [round.A, round.AAAA].some(
    (code) =>
      typeof code === "string" && code !== "ENODATA" && code !== "ENOTFOUND",
  );
  return {
    round,
    unsafe: addresses.some((address) => !publicIp(address)),
    incomplete,
    hasAddresses: addresses.length > 0,
  };
}

/** Shares c-ares failover history across validations for a bounded time. */
export class TargetDns {
  private active?: Generation;

  async validate(host: string, access: HostAccess, signal?: AbortSignal) {
    const start = performance.now();
    const rounds: DnsRound[] = [];
    const event = () => ({
      host,
      access,
      rounds,
      durationMs: Math.round(performance.now() - start),
    });
    const summary = () =>
      rounds.map((r) => `A=${r.A} AAAA=${r.AAAA}`).join(" -> ");

    const create = (): Generation => {
      try {
        const resolver = new Resolver({ timeout: 1500, tries: 2 });
        return {
          resolver,
          created: Date.now(),
          servers: resolver.getServers(),
        };
      } catch (error) {
        const setupError = errorCode(error);
        writeDnsEvent({
          ...event(),
          outcome: "failed",
          errorCode: "dns",
          setupError,
          previousServers: this.active?.servers,
        });
        throw new AppError(
          "dns",
          messages.input.dns,
          undefined,
          `DNS setup: ${setupError}`,
        );
      }
    };

    const now = Date.now();
    if (
      !this.active ||
      now < this.active.created ||
      now - this.active.created >= maxAgeMs
    ) {
      const previous = this.active;
      this.active = create();
      if (previous && !sameServers(previous, this.active))
        writeDnsEvent({
          ...event(),
          outcome: "refreshed",
          previousServers: previous.servers,
          servers: this.active.servers,
        });
    }
    let used = this.active;
    for (;;) {
      const result = await query(used, `${host}.`);
      signal?.throwIfAborted();
      rounds.push(result.round);
      if (result.unsafe) {
        if (rounds.length > 1)
          writeDnsEvent({
            ...event(),
            outcome: "failed",
            errorCode: "unsafe_url",
          });
        throw new AppError("unsafe_url", messages.input.publicUrl);
      }
      if (result.hasAddresses && !result.incomplete) {
        if (rounds.length > 1)
          writeDnsEvent({ ...event(), outcome: "recovered" });
        return;
      }
      if (rounds.length === 1) {
        // Concurrent failures of one generation can all use the first replacement.
        const next: Generation = this.active === used ? create() : this.active;
        if (result.incomplete || !sameServers(used, next)) {
          this.active = next;
          used = next;
          continue;
        }
      }
      const reason = result.incomplete
        ? messages.input.dns
        : result.round.A === "ENOTFOUND" && result.round.AAAA === "ENOTFOUND"
          ? messages.input.dnsMissing
          : messages.input.dnsEmpty;
      writeDnsEvent({ ...event(), outcome: "failed", errorCode: "dns" });
      throw new AppError("dns", reason, { publicReason: reason }, summary());
    }
  }
}

function sameServers(a: Generation, b: Generation) {
  // getServers() can reorder servers after failover. Compare the initial snapshots.
  return (
    a.servers.length === b.servers.length &&
    a.servers.every((server, i) => server === b.servers[i])
  );
}
