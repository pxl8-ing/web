import { afterEach, describe, expect, it, vi } from "vitest";
import { Route } from "../../src/routes/api/obj/book";

describe("book request origin", () => {
  afterEach(() => vi.unstubAllEnvs());

  const postBook = (url: string, origin?: string) =>
    Route.options.server.handlers.POST({
      request: new Request(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(origin && { origin }),
        },
        body: "{}",
      }),
    });

  it("accepts the configured HTTPS origin through an HTTP reverse proxy", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_BASE_URL", "https://pxl8.ing");

    const response = await postBook(
      "http://pxl8.ing/api/obj/book",
      "https://pxl8.ing",
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid input" });
  });

  it.each(["http://pxl8.ing", "https://example.com", undefined])(
    "rejects a production request with origin %s",
    async (origin) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("APP_BASE_URL", "https://pxl8.ing");

      const response = await postBook("http://pxl8.ing/api/obj/book", origin);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Invalid request origin" });
    },
  );

  it("accepts the request origin in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("APP_BASE_URL", "https://pxl8.ing");

    const response = await postBook(
      "http://localhost:3000/api/obj/book",
      "http://localhost:3000",
    );

    expect(response.status).toBe(400);
  });
});
