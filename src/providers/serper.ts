import { messages } from "../config/messages.js";
import type { RequestLimits } from "../server/request-limits.js";
import type { Usage } from "../server/usage.js";
import { defaults } from "../config/tuning.js";
import { MAX_SEARCH_HIT_URL_CHARS } from "../config/safety-limits.js";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { writeProviderAttempt } from "../server/stats.js";
import { AppError, safeError } from "../server/error.js";
import { providerResponse } from "./http.js";
import type { ScholarHit, ScholarProvider, SearchProvider } from "./types.js";

const responseSchema = z.object({
  organic: z
    .array(
      z.object({
        title: z.string(),
        link: z.string(),
        snippet: z.string().optional(),
        date: z.string().nullish(),
      }),
    )
    .default([]),
  credits: z.number().finite().nonnegative().optional(),
});

const scholarResponse = z.object({
  organic: z
    .array(
      z.object({
        title: z.string().nullish(),
        link: z.string().nullish(),
        snippet: z.string().nullish(),
        publicationInfo: z.string().nullish(),
        year: z.number().int().nullish(),
        citedBy: z.number().int().nonnegative().nullish(),
        versions: z.number().int().nonnegative().nullish(),
        id: z.string().nullish(),
        clusterId: z.string().nullish(),
        pdfUrl: z.string().nullish(),
        htmlUrl: z.string().nullish(),
      }),
    )
    .default([]),
});

function searchUrl(value: string | null | undefined) {
  if (
    value &&
    value.length <= MAX_SEARCH_HIT_URL_CHARS &&
    /^https?:\/\//i.test(value) &&
    URL.canParse(value)
  )
    return value;
}

const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function absoluteDate(date: string): string | undefined {
  const text = date.trim();
  const english = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(text);
  let iso = text;
  if (english) {
    const [, month, day, year] = english;
    const monthNumber = months.indexOf(month!) + 1;
    if (!monthNumber) return undefined;
    iso = `${year}-${String(monthNumber).padStart(2, "0")}-${day!.padStart(2, "0")}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const parsed = new Date(iso);
  if (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
  )
    return iso;
}

class SerperHttpError extends AppError {
  constructor(readonly status: number) {
    super("provider_http", `Serper returned HTTP ${status}.`);
  }
}

export function serper(
  key: string,
  settings = defaults,
  limits?: RequestLimits,
  usage?: Usage,
): SearchProvider & ScholarProvider {
  async function fetchResults<T>(
    endpoint: "search" | "scholar",
    payload: Record<string, unknown>,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
    retry?: () => void,
    deadline = Infinity,
  ): Promise<T> {
    const outer = signal ?? new AbortController().signal;
    const controller = new AbortController();
    const admission = limits?.budget();
    type RequestWindow = { signal: AbortSignal; deadline: number };
    let begin!: (window: RequestWindow) => void;
    const started = new Promise<RequestWindow>((resolve) => {
      begin = resolve;
    });
    async function request(
      requestSignal: AbortSignal,
      hedgeTrigger?: "delay" | "failure",
    ) {
      requestSignal.throwIfAborted();
      if (hedgeTrigger) retry?.();
      const startedAt = Date.now();
      const start = performance.now();
      let credits: number | null = null;
      let errorCode: string | null = null;
      try {
        const pending = providerResponse(
          "Serper",
          new URL(endpoint, "https://google.serper.dev/"),
          {
            method: "POST",
            headers: { "X-API-KEY": key, "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: requestSignal,
          },
        );
        usage?.record("serper", null, startedAt);
        const { response, body } = await pending;
        const raw =
          body && typeof body === "object" && "credits" in body
            ? body.credits
            : undefined;
        if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0)
          credits = raw;
        if (response.status === 401 || response.status === 403)
          throw new AppError(
            "provider_auth",
            "Serper rejected the API credential.",
          );
        if (response.status === 402 || response.status === 429)
          throw new AppError(
            "provider_limit",
            "Serper rate or quota limit reached.",
            response.status === 429
              ? { publicReason: messages.service.busy }
              : undefined,
          );
        if (!response.ok) throw new SerperHttpError(response.status);
        const parsed = schema.safeParse(body);
        if (!parsed.success)
          throw new AppError("provider_response", "Invalid Serper response.");
        return parsed.data;
      } catch (error) {
        errorCode = safeError(error).code;
        throw error;
      } finally {
        writeProviderAttempt(
          {
            provider: "serper",
            rung: hedgeTrigger ? "hedge" : "primary",
            hedgeTrigger,
            credits,
            durationMs: Math.round(performance.now() - start),
            errorCode,
          },
          settings,
        );
      }
    }
    const startPrimary = () => {
      outer.throwIfAborted();
      const requestSignal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(settings.serperTimeoutMs),
        outer,
      ]);
      begin({
        signal: requestSignal,
        deadline: Math.min(
          deadline,
          performance.now() + settings.serperTimeoutMs,
        ),
      });
      return request(requestSignal);
    };
    const primary =
      limits && admission
        ? limits.run(
            "serper",
            outer,
            deadline - settings.serperTimeoutMs,
            admission,
            startPrimary,
          )
        : startPrimary();
    const { signal: requestSignal, deadline: requestDeadline } =
      await Promise.race([started, primary.then(() => started)]);
    const startBackup = Promise.race([
      delay(settings.serperBackupDelayMs, "delay" as const, {
        signal: requestSignal,
      }),
      primary.then(
        () => undefined,
        (error: unknown) =>
          !requestSignal.aborted &&
          !(
            error instanceof SerperHttpError &&
            error.status < 500 &&
            error.status !== 408
          ) &&
          !(
            error instanceof AppError &&
            ["provider_auth", "provider_limit", "local_rate_limit"].includes(
              error.code,
            )
          )
            ? ("failure" as const)
            : undefined,
      ),
    ]);
    const backup = startBackup.then((start) => {
      if (!start) return primary;
      requestSignal.throwIfAborted();
      const hedge = () => request(requestSignal, start);
      return limits && admission
        ? limits.run("serper", requestSignal, requestDeadline, admission, hedge)
        : hedge();
    });
    return Promise.any([primary, backup])
      .catch((error: AggregateError) => {
        throw (
          error.errors.find(
            (failure: unknown) =>
              failure instanceof AppError &&
              failure.code === "local_rate_limit",
          ) ?? error.errors[0]
        );
      })
      .finally(() => controller.abort());
  }
  return {
    name: "serper",
    async search(
      {
        query,
        limit,
        recency,
        site,
        exclude_domains = [],
        location,
        gl = settings.searchGl,
        hl = settings.searchHl,
        page,
        autocorrect,
        tbs,
      },
      signal,
      retry,
      deadline = Infinity,
    ) {
      const queryWithOperators = [
        query,
        ...(site ? [`site:${site}`] : []),
        ...exclude_domains.map((host) => `-site:${host}`),
      ].join(" ");
      const freshness = { day: "d", week: "w", month: "m", year: "y" };
      const response = await fetchResults(
        "search",
        {
          q: queryWithOperators,
          num: limit,
          gl,
          hl,
          location,
          page,
          autocorrect,
          tbs: recency ? `qdr:${freshness[recency]}` : tbs,
        },
        responseSchema,
        signal,
        retry,
        deadline,
      );
      return response.organic
        .filter(({ link }) => {
          if (!searchUrl(link)) return false;
          const host = new URL(link).hostname.replace(/\.$/, "");
          return !exclude_domains.some(
            (excluded) => host === excluded || host.endsWith(`.${excluded}`),
          );
        })
        .slice(0, limit)
        .map(({ title, link, snippet, date }) => ({
          title: title.slice(0, 160),
          url: link,
          snippet: snippet?.slice(0, 320),
          date: date?.slice(0, 80),
          dateIso: date ? absoluteDate(date) : undefined,
        }));
    },
    async searchScholar(
      { query, sort, year_from, year_to, reviews_only, cites, page, gl, hl },
      signal,
      retry,
      deadline,
    ) {
      const { organic } = await fetchResults(
        "scholar",
        {
          q: query,
          scisbd: sort === "recent" ? 2 : undefined,
          as_ylo: year_from,
          as_yhi: year_to,
          as_rr: reviews_only ? 1 : undefined,
          cites,
          page,
          gl,
          hl,
        },
        scholarResponse,
        signal,
        retry,
        deadline,
      );
      const papers: ScholarHit[] = [];
      for (const paper of organic) {
        if (!paper.title?.trim()) continue;
        papers.push({
          title: paper.title.slice(0, 200),
          url: searchUrl(paper.link),
          snippet: paper.snippet?.slice(0, 320),
          publicationInfo: paper.publicationInfo?.slice(0, 512),
          year: paper.year ?? undefined,
          citedBy: paper.citedBy ?? undefined,
          versions: paper.versions ?? undefined,
          id: paper.id ?? undefined,
          clusterId: paper.clusterId ?? undefined,
          pdfUrl: searchUrl(paper.pdfUrl),
          htmlUrl: searchUrl(paper.htmlUrl),
        });
      }
      return papers;
    },
  };
}
