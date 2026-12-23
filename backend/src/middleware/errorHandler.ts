import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { env } from "../config/env.js";
import { redactSecrets } from "../utils/redact.js";

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.name = "HttpError";
  }
}

export function scrubErrorMessageForClient(message: string): string {
  const scrubbed = redactSecrets(message, {
    secrets: [env.falKey, env.cloudflareApiToken, env.cloudflareAccountId, env.authSecret, env.databaseUrl],
  });
  if (env.nodeEnv !== "production") {
    return scrubbed;
  }

  return scrubbed
    .replace(/\s+in\s+backend\/\.env\b/gi, "")
    .replace(/\bCopy\s+backend\/\.env\.example\s+to\s+backend\/\.env\b[^.]*\.?/gi, "")
    .trim();
}

export function notFoundHandler(_req: Request, res: Response): void {
  const requestId = res.locals.requestId as string | undefined;
  res.status(404).json({
    error: {
      code: "NOT_FOUND",
      message: "The requested API endpoint does not exist.",
      ...(requestId ? { requestId } : {}),
    },
  });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const requestId = res.locals.requestId as string | undefined;

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid request payload.",
        ...(requestId ? { requestId } : {}),
        details: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: scrubErrorMessageForClient(issue.message),
        })),
      },
    });
    return;
  }

  if (err instanceof HttpError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: scrubErrorMessageForClient(err.message),
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  if (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    (err as { type?: unknown }).type === "entity.too.large"
  ) {
    res.status(413).json({
      error: {
        code: "MEDIA_TOO_LARGE",
        message: "Request payload exceeds the maximum allowed size limit.",
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  if (
    err instanceof SyntaxError &&
    "body" in err &&
    ((err as { type?: unknown }).type === "entity.parse.failed" ||
      (err as { status?: unknown }).status === 400)
  ) {
    res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "Malformed JSON request body.",
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  const rawMessage = err instanceof Error ? err.message : "An unexpected server error occurred.";
  const safeLogMessage = redactSecrets(rawMessage, {
    secrets: [env.falKey, env.cloudflareApiToken, env.cloudflareAccountId, env.authSecret, env.databaseUrl],
  });
  console.error(
    `[backend] Unhandled error requestId=${requestId ?? "none"} method=${req.method} path=${req.path}: ${safeLogMessage}`,
  );

  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected server error occurred.",
      ...(requestId ? { requestId } : {}),
    },
  });
}
