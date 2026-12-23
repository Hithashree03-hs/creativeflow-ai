const SECRET_QUERY_PARAM_PATTERN =
  /([?&](?:token|sig|key|secret|password|passwd|auth|api_key|apikey)=)([^&\s]+)/gi;
const POSTGRES_CREDENTIALS_PATTERN = /(postgres(?:ql)?:\/\/)([^\s/@:]+:[^\s/@]+@|[^\s/@]+@)/gi;
const AUTHORIZATION_PREFIX_PATTERN =
  /\b(Key|Bearer)\s+(?=[A-Za-z0-9._-]+:[A-Za-z0-9._-]+|[A-Za-z0-9:._-]{16,})[A-Za-z0-9:._-]+/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9:._-]{6,}/gi;
const BASIC_TOKEN_PATTERN = /\bBasic\s+[A-Za-z0-9+/=]{6,}/gi;
const CLOUDFLARE_ACCOUNT_PATH_PATTERN = /(\/accounts\/)([^/\s?#]+)(\/ai\/)/gi;
const NEON_HOSTNAME_PATTERN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.(?:tech|build)\b/gi;

export interface RedactOptions {
  secrets?: Array<string | undefined | null>;
}

function safeDecodeUriComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function extractDatabaseUrlComponents(raw: string): string[] {
  if (!/^postgres(?:ql)?:\/\//i.test(raw)) {
    return [];
  }
  try {
    const parsed = new URL(raw);
    const items: string[] = [];
    if (parsed.hostname) items.push(parsed.hostname);
    if (parsed.username) {
      items.push(parsed.username);
      const decodedUser = safeDecodeUriComponent(parsed.username);
      if (decodedUser) items.push(decodedUser);
    }
    if (parsed.password) {
      items.push(parsed.password);
      const decodedPass = safeDecodeUriComponent(parsed.password);
      if (decodedPass) items.push(decodedPass);
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Scrubs API keys, bearer tokens, basic auth strings, PostgreSQL credentials,
 * decoded DB URL components, Neon hostnames, Cloudflare account IDs, and signed
 * query parameters from error text and logs.
 */
export function redactSecrets(message: string, options: RedactOptions = {}): string {
  if (!message) return "";

  let safe = message.replace(AUTHORIZATION_PREFIX_PATTERN, "$1 [REDACTED]");
  safe = safe.replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]");
  safe = safe.replace(BASIC_TOKEN_PATTERN, "Basic [REDACTED]");
  safe = safe.replace(POSTGRES_CREDENTIALS_PATTERN, "$1[REDACTED]@");
  safe = safe.replace(CLOUDFLARE_ACCOUNT_PATH_PATTERN, "$1[REDACTED]$3");
  safe = safe.replace(SECRET_QUERY_PARAM_PATTERN, "$1[REDACTED]");

  const expanded = new Set<string>();
  for (const candidate of options.secrets ?? []) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    if (trimmed.length >= 4) {
      expanded.add(trimmed);
    }
    for (const part of extractDatabaseUrlComponents(trimmed)) {
      if (part.length >= 4) {
        expanded.add(part);
      }
    }
  }

  // Replace longest values first so full URLs/tokens are scrubbed before shorter substrings.
  const orderedSecrets = Array.from(expanded).sort((a, b) => b.length - a.length);
  for (const secret of orderedSecrets) {
    safe = safe.replaceAll(secret, "[REDACTED]");
  }

  // Fallback scrub for bare Neon hostnames in DNS/network/TLS error messages.
  safe = safe.replace(NEON_HOSTNAME_PATTERN, "[REDACTED_HOST]");

  return safe;
}
