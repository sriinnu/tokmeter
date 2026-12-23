import { afterEach, describe, expect, it, vi } from "vitest";
import { probeDaemonReady } from "./daemon-client.js";

describe("probeDaemonReady", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 'warming' when /api/ready reports { ready: true, warming: true }", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ ready: true, warming: true }), { status: 200 })
        )
    );
    await expect(probeDaemonReady("http://127.0.0.1:9877")).resolves.toBe("warming");
  });

  it("returns 'warming' when /api/ready reports { ready: false }", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ready: false }), { status: 200 }))
    );
    await expect(probeDaemonReady("http://127.0.0.1:9877")).resolves.toBe("warming");
  });

  it("returns 'ready' when /api/ready reports { ready: true, warming: false }", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ ready: true, warming: false }), { status: 200 })
        )
    );
    await expect(probeDaemonReady("http://127.0.0.1:9877")).resolves.toBe("ready");
  });

  it("returns 'down' on non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 503 })));
    await expect(probeDaemonReady("http://127.0.0.1:9877")).resolves.toBe("down");
  });
});
