import { describe, expect, it } from "vitest";
import { initialHealth, readHealth, refreshHealth } from "./health";

describe("server and database health", () => {
  it("keeps the server available with an independent last-good database time", async () => {
    const healthy = await readHealth(Response.json({ server: "available", database: "available" }));
    const initial = refreshHealth(initialHealth(), { type: "received", value: healthy, at: 100 });
    const health = await readHealth(
      Response.json({ server: "available", database: "unavailable" }, { status: 503 }),
    );
    const down = refreshHealth(initial, { type: "received", value: health, at: 200 });
    expect(down).toEqual({
      probe: {
        phase: "available",
        snapshot: { at: 200, value: { server: "available", database: "unavailable" } },
      },
      databaseLastGoodAt: 100,
    });
    expect(refreshHealth(down, { type: "lost" })).toEqual({
      probe: { phase: "unavailable", snapshot: down.probe.snapshot },
      databaseLastGoodAt: 100,
    });
  });

  it("does not interpret an unshaped gateway 503 or contradictory status as current health", async () => {
    await expect(
      readHealth(Response.json({ detail: "Service unavailable" }, { status: 503 })),
    ).rejects.toThrow();
    await expect(
      readHealth(Response.json({ server: "available", database: "available" }, { status: 503 })),
    ).rejects.toThrow();
  });
});
