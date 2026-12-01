import { RequestLimits } from "./request-limits.js";
import { Usage } from "./usage.js";
import { ResultCache } from "../tools/result-cache.js";
import type {
  ScholarHit,
  SearchHit,
  ScrapeResult,
} from "../providers/types.js";
import type { Config } from "../config/index.js";
import {
  browserScraper,
  scrapflyBrowser,
} from "../providers/scrapfly-browser.js";
import { scrapflyScrape } from "../providers/scrapfly-scrape.js";
import { serper } from "../providers/serper.js";
import { ytDlp } from "../providers/yt-dlp.js";
import { browserSessions } from "../tools/browser.js";
import { OutputFiles } from "../tools/output-files.js";
import { scrapeTools } from "../tools/scrape.js";
import { registerScholar, registerSearch } from "../tools/search.js";
import { youtubeTool } from "../tools/youtube.js";
import { createMcpHttp } from "./http.js";

export function createApp(config: Config) {
  const limits = new RequestLimits(config);
  const usage = new Usage(config);
  const searchCache = new ResultCache<SearchHit[]>(config);
  const scholarCache = new ResultCache<ScholarHit[]>(config);
  const scrapeCache = new ResultCache<ScrapeResult & { tried: string[] }>(
    config,
  );
  const search = { serper: serper(config.serperKey, config, limits, usage) };
  const browser = config.scrapflyKey
    ? { scrapfly: scrapflyBrowser(config.scrapflyKey, config, limits, usage) }
    : undefined;
  const scrape =
    config.scrapflyKey && browser
      ? {
          scrapfly: scrapflyScrape(config.scrapflyKey, config, limits, usage),
          "scrapfly-browser": browserScraper(browser.scrapfly),
        }
      : undefined;

  const files = new OutputFiles(config.outputDirectory, config);
  files.cleanup();
  const registerYouTube = youtubeTool([ytDlp(limits, config)], files, config);
  // Browsers outlive the request that opened them, so they are kept here.
  const browsers = browser
    ? browserSessions(
        config.browserProviders.map((name) => browser[name]),
        files,
        config,
      )
    : undefined;
  const registerScrapes = scrape
    ? scrapeTools(
        config.scrapeProviders.map((name) => scrape[name]),
        files,
        config,
        scrapeCache,
      )
    : undefined;
  const server = createMcpHttp(
    config.token,
    (mcp) => {
      registerYouTube(mcp);
      registerSearch(
        mcp,
        config.searchProviders.map((name) => search[name]),
        config,
        searchCache,
      );
      registerScholar(mcp, search.serper, config, scholarCache);
      registerScrapes?.(mcp);
      browsers?.register(mcp);
    },
    config,
  );
  server.once("close", () => {
    void browsers
      ?.close()
      .catch(() => console.error("Browser session cleanup failed."));
  });
  const cleanup = setInterval(
    () => {
      try {
        files.cleanup();
      } catch {
        console.error("Could not clean up saved tool outputs.");
      }
    },
    Math.min(15 * 60_000, config.outputMaxAgeMs),
  ).unref();
  server.once("close", () => clearInterval(cleanup));
  return server;
}
