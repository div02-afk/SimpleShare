import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthog = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthog }));

describe("analytics", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends events captured before PostHog has loaded, in order", async () => {
    vi.stubEnv("VITE_PUBLIC_POSTHOG_KEY", "key");
    const { capture, startAnalytics } = await import("./analytics");

    capture("first", { size: 1 });
    startAnalytics();
    capture("second", {});
    expect(posthog.capture).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(posthog.capture.mock.calls).toEqual([
        ["first", { size: 1 }],
        ["second", {}],
      ]);
    });
    expect(posthog.init).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a key", async () => {
    vi.stubEnv("VITE_PUBLIC_POSTHOG_KEY", "");
    const { capture, startAnalytics } = await import("./analytics");

    startAnalytics();
    capture("event", {});
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(posthog.init).not.toHaveBeenCalled();
  });
});
