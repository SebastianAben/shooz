import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as health } from "@/app/api/health/route";
import AnimationLabPage from "@/app/animation-lab/page";
import { isHttpsRequest } from "@/server/security";
import { handleRouteError } from "@/server/trivia";
import * as datasetLoader from "@/server/trivia/datasetLoader";
import nextConfig from "../../next.config";

vi.mock("@/prototypes/animation-lab/AnimationLabView", () => ({ AnimationLabView: () => null }));
vi.mock("@/prototypes/animation-lab/ProductionClipInspector", () => ({ ProductionClipInspector: () => null }));

describe("Ready for players", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("keeps the animation lab away from players", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => AnimationLabPage()).toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    vi.stubEnv("SHOOZ_DEV_TOOLS", "1");
    expect(() => AnimationLabPage()).not.toThrow();
  });

  it("writes an unexpected error to the server log, without the values of the query", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = new Error("connection reset");
    const response = handleRouteError(new Error("Failed query: select … params: someone@example.test", { cause }));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("connection reset");
    const line = log.mock.calls.flat().join(" ");
    expect(line).toContain("connection reset");
    expect(line).not.toContain("someone@example.test");
  });

  it("knows the site is https when the proxy in front reports http", () => {
    const request = (host: string) =>
      new Request("http://127.0.0.1:3000/api/wallet", { headers: { host, "x-forwarded-proto": "http" } });
    vi.stubEnv("BETTER_AUTH_URL", "https://play.shooz.example");
    expect(isHttpsRequest(request("play.shooz.example"))).toBe(true);
    expect(isHttpsRequest(request("play.shooz.example:443"))).toBe(true);
    expect(isHttpsRequest(request("192.168.0.101:3000"))).toBe(false);
    vi.stubEnv("BETTER_AUTH_URL", "http://play.shooz.example");
    expect(isHttpsRequest(request("play.shooz.example"))).toBe(false);
  });

  it("answers the health check, and says so when the database is gone", async () => {
    vi.stubEnv("DATABASE_URL", "");
    expect((await health()).status).toBe(200);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("DATABASE_URL", "postgresql://127.0.0.1:1/none");
    const down = await health();
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ok: false });
  });

  it("is not healthy when the question bank cannot fill a match", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(datasetLoader, "loadCuratedDataset").mockReturnValue({ prompts: [], entities: [], isSyntheticFallback: false });
    expect((await health()).status).toBe(503);
  });

  it("does not let another site put the game in a frame, and names no framework", async () => {
    const rules = await nextConfig.headers!();
    const everywhere = rules.find((rule) => rule.source === "/:path*")!.headers;
    expect(everywhere).toContainEqual({ key: "X-Content-Type-Options", value: "nosniff" });
    expect(everywhere.find(({ key }) => key === "Content-Security-Policy")!.value).toContain("frame-ancestors 'none'");
    expect(nextConfig.poweredByHeader).toBe(false);
  });
});
