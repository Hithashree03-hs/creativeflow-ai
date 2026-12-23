import { isIP } from "node:net";

const ALLOWED_HOST_SUFFIXES = [
  "fal.media",
  "fal.ai",
  "fal.run",
  "storage.googleapis.com",
];

/**
 * Validates that an external media URL uses HTTPS without embedded credentials,
 * loopback/internal hostnames, or raw IP literals, and matches an authorized media host.
 */
export function isAllowedArtifactMediaUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:") {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }

  if (isIP(host) !== 0) {
    return false;
  }

  return ALLOWED_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}
