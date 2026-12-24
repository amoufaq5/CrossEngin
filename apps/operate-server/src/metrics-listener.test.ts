import { request } from "node:http";

import { describe, expect, it } from "vitest";

import {
  formatMetricsListener,
  handleMetricsRequest,
  isLoopbackHost,
  startMetricsListener,
} from "./metrics-listener.js";
import { PROMETHEUS_CONTENT_TYPE } from "./metrics.js";

describe("handleMetricsRequest", () => {
  const render = (): string => "crossengin_build_info 1\n";

  it("serves GET /metrics as the Prometheus text format, ignoring a query string", () => {
    const r = handleMetricsRequest("GET", "/metrics?x=1", render);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body).toBe("crossengin_build_info 1\n");
  });

  it("answers HEAD with the headers and no body", () => {
    const r = handleMetricsRequest("HEAD", "/metrics", render);
    expect(r.status).toBe(200);
    expect(r.body).toBe("");
  });

  it("serves nothing but /metrics, and nothing but GET and HEAD", () => {
    expect(handleMetricsRequest("GET", "/", render).status).toBe(404);
    expect(handleMetricsRequest("GET", "/v1/products", render).status).toBe(404);
    expect(handleMetricsRequest("GET", "/metrics/", render).status).toBe(404);
    const post = handleMetricsRequest("POST", "/metrics", render);
    expect(post.status).toBe(405);
    expect(post.headers["allow"]).toBe("GET, HEAD");
  });

  it("answers 500 without the error's text when rendering throws", () => {
    const r = handleMetricsRequest("GET", "/metrics", () => {
      throw new Error("secret detail");
    });
    expect(r.status).toBe(500);
    expect(r.body).not.toContain("secret");
  });
});

describe("isLoopbackHost", () => {
  it("knows the loopback addresses and nothing else", () => {
    expect(["127.0.0.1", "127.1.2.3", "::1", "localhost"].map(isLoopbackHost)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(["0.0.0.0", "::", "10.0.0.5", "192.168.1.2"].map(isLoopbackHost)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("formatMetricsListener", () => {
  it("says the listener is separate and warns by name about a non-loopback bind", () => {
    expect(formatMetricsListener({ host: "127.0.0.1", port: 9464 }, 340)).toContain(
      "127.0.0.1:9464",
    );
    expect(formatMetricsListener({ host: "127.0.0.1", port: 9464 }, 340)).not.toContain(
      "NOT a loopback",
    );
    expect(formatMetricsListener({ host: "0.0.0.0", port: 9464 }, 340)).toContain("NOT a loopback");
    expect(formatMetricsListener({ host: "::1", port: 9464 }, 1)).toContain("[::1]:9464");
  });
});

describe("startMetricsListener", () => {
  it("binds the address it is given and serves the rendered text", async () => {
    const running = await startMetricsListener({
      host: "127.0.0.1",
      port: 0,
      render: () => "up 1\n",
    });
    try {
      const address = running.server.address();
      expect(typeof address === "object" && address !== null ? address.address : null).toBe(
        "127.0.0.1",
      );
      const body = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: running.port, path: "/metrics" }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        });
        req.on("error", reject);
        req.end();
      });
      expect(body).toEqual({ status: 200, text: "up 1\n" });
    } finally {
      await running.close();
    }
  });

  it("fails the boot when the port is taken rather than serving nowhere", async () => {
    const first = await startMetricsListener({ host: "127.0.0.1", port: 0, render: () => "" });
    try {
      await expect(
        startMetricsListener({ host: "127.0.0.1", port: first.port, render: () => "" }),
      ).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.close();
    }
  });
});
