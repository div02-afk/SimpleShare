import type { PostHog, Properties } from "posthog-js";

const apiKey = import.meta.env.VITE_PUBLIC_POSTHOG_KEY;
const apiHost = import.meta.env.VITE_PUBLIC_POSTHOG_HOST;

let loading: Promise<PostHog | null> | undefined;

async function load(key: string): Promise<PostHog | null> {
  try {
    const { default: posthog } = await import("posthog-js");
    posthog.init(key, {
      ...(apiHost && { api_host: apiHost }),
      defaults: "2026-01-30",
    });
    return posthog;
  } catch {
    // Blocked or offline. The app works without it.
    return null;
  }
}

/** PostHog is big, so it is only loaded once the page is ready to use. */
export function startAnalytics(): void {
  if (apiKey) {
    loading ??= load(apiKey);
  }
}

/** Events captured while PostHog is still loading are sent once it is ready. */
export function capture(event: string, properties: Properties): void {
  startAnalytics();
  void loading?.then((posthog) => posthog?.capture(event, properties));
}
