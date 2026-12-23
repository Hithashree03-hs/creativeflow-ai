import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import helmet from "helmet";

const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inboundRaw = req.headers["x-request-id"];
  const candidate = Array.isArray(inboundRaw) ? inboundRaw[0] : inboundRaw;
  const cleaned = typeof candidate === "string" ? candidate.trim() : "";
  const requestId = SAFE_REQUEST_ID_PATTERN.test(cleaned) ? cleaned : randomUUID();

  res.locals.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
}

export function createSecurityHeadersMiddleware(options: {
  isProduction: boolean;
}): RequestHandler {
  const helmetMiddleware = helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    dnsPrefetchControl: { allow: false },
    frameguard: { action: "deny" },
    hsts: options.isProduction
      ? {
          maxAge: 31536000,
          includeSubDomains: true,
        }
      : false,
    noSniff: true,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    xPoweredBy: false,
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    helmetMiddleware(req, res, next);
  };
}
