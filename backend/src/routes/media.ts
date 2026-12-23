import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { getAuthenticatedUser } from "../middleware/auth.js";
import { HttpError } from "../middleware/errorHandler.js";
import { validateBody, validateQuery } from "../middleware/validate.js";
import type { AuthService } from "../services/authService.js";
import {
  defaultCloudflareImageService,
  type CloudflareImageService,
} from "../services/cloudflareImage.js";
import {
  defaultDemoAgentService,
  getDemoAssetByKey,
  type DemoAgentService,
} from "../services/demoAgent.js";
import { mapSdkError, type FalAgentService } from "../services/falAgent.js";
import type { ConversationStore } from "../services/sessionStore.js";
import type { MediaSignatureAction, MediaSigningService } from "../utils/mediaSigning.js";
import { isAllowedArtifactMediaUrl } from "../utils/mediaUrl.js";
import { redactSecrets } from "../utils/redact.js";

export { isAllowedArtifactMediaUrl };

const downloadQuerySchema = z.object({
  conversationId: z.uuid(),
  artifactId: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
  fileIndex: z.coerce.number().int().min(0).max(20).default(0),
});

const generatedAssetParamsSchema = z.object({
  conversationId: z.uuid(),
  artifactId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  fileIndex: z.coerce.number().int().min(0).max(20),
});

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120000;
export const MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;
export const DEFAULT_MAX_VIDEO_UPLOAD_BYTES = 5 * 1024 * 1024;

function formatUploadLimitLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MiB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KiB`;
  }
  return `${bytes} bytes`;
}

function buildVideoDisabledMessage(): string {
  return "Video uploads are disabled while Video Studio V2 is coming soon.";
}

function buildVideoLimitMessage(maxBytes: number): string {
  return `Uploaded video exceeds the ${formatUploadLimitLabel(maxBytes)} limit while Video Studio V2 is coming soon.`;
}

const ALLOWED_EXTENSIONS_BY_MIME: Record<string, readonly string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
  "video/mp4": ["mp4"],
  "video/webm": ["webm"],
  "video/quicktime": ["mov", "qt"],
};

const refreshMediaSchema = z.union([
  z.object({
    conversationId: z.uuid(),
    artifactId: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
    fileIndex: z.coerce.number().int().min(0).max(20).default(0),
  }),
  z.object({
    conversationId: z.uuid(),
    uploadId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  }),
]);

const uploadQuerySchema = z.object({
  conversationId: z.uuid(),
});

const uploadedAssetParamsSchema = z.object({
  conversationId: z.uuid(),
  uploadId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});

const ALLOWED_IMAGE_UPLOAD_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

const ALLOWED_VIDEO_UPLOAD_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

const SUPPORTED_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "M4V ",
  "dash",
  "f4v ",
  "MSNV",
]);

const DISALLOWED_ISO_BMFF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
  "avif",
  "avis",
  "M4A ",
  "M4B ",
  "M4P ",
  "jp2 ",
  "jpx ",
  "crx ",
]);

const SVG_SANDBOX_CSP = "default-src 'none'; sandbox";

function getBaseMimeType(mimeType: string | undefined): string {
  return mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
}

function applySvgSandboxCsp(
  res: Response,
  actualMimeType: string,
  fallbackMimeType?: string,
): void {
  if (
    getBaseMimeType(actualMimeType) === "image/svg+xml" ||
    getBaseMimeType(fallbackMimeType) === "image/svg+xml"
  ) {
    res.setHeader("Content-Security-Policy", SVG_SANDBOX_CSP);
  }
}

async function cancelResponseBody(
  upstream: globalThis.Response | undefined,
): Promise<void> {
  if (!upstream?.body || upstream.bodyUsed) return;
  await upstream.body.cancel().catch(() => undefined);
}

export function detectUploadedMediaType(
  buf: Buffer,
): { mediaType: "image" | "video"; mimeType: string } | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mediaType: "image", mimeType: "image/png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mediaType: "image", mimeType: "image/jpeg" };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mediaType: "image", mimeType: "image/webp" };
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return { mediaType: "image", mimeType: "image/gif" };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const rawBoxSize = buf.readUInt32BE(0);
    let boxSize = rawBoxSize;
    let majorBrandOffset = 8;
    let compatibleBrandsOffset = 16;

    if (rawBoxSize === 1) {
      // ISO BMFF 64-bit extended size box (`largesize` occupies bytes 8..15).
      if (buf.length < 20) {
        return null;
      }
      const largeSize = buf.readBigUInt64BE(8);
      if (largeSize < 24n) {
        return null;
      }
      boxSize = largeSize > BigInt(buf.length) ? buf.length : Number(largeSize);
      majorBrandOffset = 16;
      compatibleBrandsOffset = 24;
    } else if (rawBoxSize !== 0 && rawBoxSize < 16) {
      return null;
    }

    const majorBrand = buf.subarray(majorBrandOffset, majorBrandOffset + 4).toString("ascii");
    if (majorBrand === "qt  ") {
      return { mediaType: "video", mimeType: "video/quicktime" };
    }
    if (DISALLOWED_ISO_BMFF_BRANDS.has(majorBrand)) {
      return null;
    }

    const scanEnd = Math.min(buf.length, boxSize >= compatibleBrandsOffset ? boxSize : buf.length);
    let hasSupportedMp4Brand = SUPPORTED_MP4_BRANDS.has(majorBrand);
    for (let offset = compatibleBrandsOffset; offset + 4 <= scanEnd; offset += 4) {
      const compatibleBrand = buf.subarray(offset, offset + 4).toString("ascii");
      if (DISALLOWED_ISO_BMFF_BRANDS.has(compatibleBrand)) {
        return null;
      }
      if (SUPPORTED_MP4_BRANDS.has(compatibleBrand)) {
        hasSupportedMp4Brand = true;
      }
    }
    return hasSupportedMp4Brand ? { mediaType: "video", mimeType: "video/mp4" } : null;
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return { mediaType: "video", mimeType: "video/webm" };
  }
  return null;
}

function sanitizeUploadFilename(rawHeader: string | string[] | undefined, mimeType: string): string {
  const rawValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  let decoded = rawValue ?? "";
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Use raw value if header was not percent-encoded
  }
  const baseName = decoded.split(/[\\/]/).pop() ?? "";
  const cleaned = baseName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const allowedExts =
    ALLOWED_EXTENSIONS_BY_MIME[mimeType] ?? [MIME_EXTENSIONS[mimeType] ?? "bin"];
  const canonicalExt = allowedExts[0] ?? "bin";

  if (cleaned && cleaned !== "." && cleaned !== "..") {
    const lastDot = cleaned.lastIndexOf(".");
    const rawStem = lastDot > 0 ? cleaned.slice(0, lastDot) : cleaned.replace(/^\.+/, "");
    const rawExt = lastDot > 0 ? cleaned.slice(lastDot + 1).toLowerCase() : "";
    const safeStem = rawStem.replace(/^\.+/, "").slice(0, 72) || "upload";
    const resolvedExt = allowedExts.includes(rawExt) ? rawExt : canonicalExt;
    return `${safeStem}.${resolvedExt}`.slice(0, 80);
  }
  return `upload.${canonicalExt}`;
}

function isAllowedUploadHeaderContentType(headerContentType: string): boolean {
  if (!headerContentType || headerContentType === "application/octet-stream") {
    return true;
  }
  return (
    ALLOWED_IMAGE_UPLOAD_MIME_TYPES.has(headerContentType) ||
    ALLOWED_VIDEO_UPLOAD_MIME_TYPES.has(headerContentType)
  );
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "model/gltf-binary": "glb",
};

function isUrlExpiredOrExpiring(urlExpiresAt: string | null): boolean {
  if (!urlExpiresAt) return false;
  const expiresMs = Date.parse(urlExpiresAt);
  if (Number.isNaN(expiresMs)) return false;
  return expiresMs <= Date.now() + 15000;
}

function isAllowedMediaContentType(mimeType: string): boolean {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    base.startsWith("image/") ||
    base.startsWith("video/") ||
    base.startsWith("audio/") ||
    base.startsWith("model/") ||
    base === "application/octet-stream"
  );
}

function buildSafeFilename(artifactId: string, mimeType: string, index: number): string {
  const safeId = artifactId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "asset";
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = MIME_EXTENSIONS[baseMime] ?? "bin";
  const suffix = index > 0 ? `-${index + 1}` : "";
  return `creativeflow-${safeId}${suffix}.${ext}`;
}

function getQueryParamString(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (Array.isArray(val) && typeof val[0] === "string") return val[0];
  return undefined;
}

async function resolveMediaRequestUserId(params: {
  req: Request;
  authService: AuthService;
  mediaSigner: MediaSigningService;
  action: MediaSignatureAction;
  scope: string;
}): Promise<string> {
  const { req, authService, mediaSigner, action, scope } = params;
  const uid = getQueryParamString(req.query.uid);
  const exp = getQueryParamString(req.query.exp);
  const sig = getQueryParamString(req.query.sig);

  // If signed URL query parameters are present, strictly validate signature & resource binding.
  // Never bypass an invalid, tampered, or mismatched signature via a cookie/bearer session.
  if (uid !== undefined || exp !== undefined || sig !== undefined) {
    const verification = mediaSigner.verifySignedParams({ action, scope, uid, exp, sig });
    if (!verification.ok) {
      if (verification.reason === "expired") {
        throw new HttpError(401, "MEDIA_URL_EXPIRED", "Media access URL has expired.");
      }
      throw new HttpError(
        403,
        "INVALID_MEDIA_SIGNATURE",
        "Media access signature is invalid for this resource.",
      );
    }
    return verification.userId;
  }

  const extracted = authService.extractTokenFromRequest(req);
  if (!extracted) {
    throw new HttpError(401, "UNAUTHENTICATED", "Authentication required to access media.");
  }
  const verified = await authService.verifySessionToken(extracted.token);
  if (!verified) {
    throw new HttpError(401, "SESSION_EXPIRED", "Session has expired or is invalid.");
  }
  return verified.user.id;
}

async function assertOwnedConversation(
  store: ConversationStore,
  conversationId: string,
  userId: string,
) {
  const access = await store.getAccess(conversationId, userId);
  if (access.status === "not_found") {
    throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
  }
  if (access.status === "forbidden") {
    throw new HttpError(403, "FORBIDDEN", "You do not have access to this conversation's media.");
  }
  return access.record;
}

export interface DemoAssetsRouterOptions {
  store: ConversationStore;
  authService: AuthService;
  mediaSigner: MediaSigningService;
}

export function createDemoAssetsRouter(options: DemoAssetsRouterOptions) {
  const { store, authService, mediaSigner } = options;
  const router = Router();

  router.get("/assets/:assetKey", async (req, res, next) => {
    try {
      const conversationId = getQueryParamString(req.query.conversationId);
      const assetKey = req.params.assetKey;
      const hasSignedParams =
        req.query.uid !== undefined || req.query.exp !== undefined || req.query.sig !== undefined;

      if (hasSignedParams && !conversationId) {
        throw new HttpError(
          403,
          "INVALID_MEDIA_SIGNATURE",
          "Demo media access signature must be scoped to a Demo conversation.",
        );
      }

      const scope = conversationId ? `${conversationId}:${assetKey}` : `direct:${assetKey}`;

      const userId = await resolveMediaRequestUserId({
        req,
        authService,
        mediaSigner,
        action: "demo",
        scope,
      });

      if (conversationId) {
        const idCheck = z.uuid().safeParse(conversationId);
        if (!idCheck.success) {
          throw new HttpError(400, "VALIDATION_ERROR", "Invalid conversation identifier.");
        }
        const conversation = await assertOwnedConversation(store, idCheck.data, userId);
        if (conversation.mode !== "demo") {
          throw new HttpError(403, "FORBIDDEN", "Demo assets are only available inside Demo sessions.");
        }
      }

      const asset = getDemoAssetByKey(assetKey);
      if (!asset) {
        throw new HttpError(404, "DEMO_ASSET_NOT_FOUND", "Requested demo asset was not found.");
      }

      res.setHeader("Content-Type", asset.mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Cache-Control", "private, max-age=300");
      applySvgSandboxCsp(res, asset.mimeType);

      await new Promise<void>((resolve, reject) => {
        res.sendFile(asset.filePath, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpError) {
        next(err);
        return;
      }
      next(new HttpError(404, "DEMO_ASSET_UNAVAILABLE", "Demo sample file could not be loaded."));
    }
  });

  return router;
}

export interface UploadInFlightReservation {
  readonly userId: string;
  getReservedBytes(): number;
  /**
   * Atomically checks `(existingStorageBytes + otherInFlightBytes + nextReserved) <= maxStorageBytes`
   * and grows this request's reservation up to `targetBytes` without double-counting itself.
   */
  tryReserveUpTo(
    targetBytes: number,
    existingStorageBytes: number,
    maxStorageBytes: number,
  ): boolean;
  /** Releases this request's reserved bytes from the user aggregate exactly once. */
  release(): number;
}

export interface UploadInFlightTracker {
  getInFlightBytes(userId: string): number;
  createReservation(userId: string): UploadInFlightReservation;
}

/**
 * Tracks per-user in-flight upload reservations so concurrent Content-Length and chunked
 * uploads share one storage budget without any single upload counting itself twice.
 */
export function createUploadInFlightTracker(): UploadInFlightTracker {
  const inFlightBytesByUser = new Map<string, number>();

  return {
    getInFlightBytes(userId: string): number {
      return inFlightBytesByUser.get(userId) ?? 0;
    },
    createReservation(userId: string): UploadInFlightReservation {
      let reservedBytes = 0;
      let released = false;

      return {
        userId,
        getReservedBytes(): number {
          return reservedBytes;
        },
        tryReserveUpTo(
          targetBytes: number,
          existingStorageBytes: number,
          maxStorageBytes: number,
        ): boolean {
          if (released) {
            return false;
          }
          const normalizedTarget = Math.max(0, targetBytes);
          const totalInFlightForUser = inFlightBytesByUser.get(userId) ?? 0;
          const otherInFlightBytes = Math.max(0, totalInFlightForUser - reservedBytes);
          const nextReserved = Math.max(reservedBytes, normalizedTarget);

          if (existingStorageBytes + otherInFlightBytes + nextReserved > maxStorageBytes) {
            return false;
          }

          if (nextReserved > reservedBytes) {
            inFlightBytesByUser.set(userId, otherInFlightBytes + nextReserved);
            reservedBytes = nextReserved;
          }
          return true;
        },
        release(): number {
          if (released) {
            return 0;
          }
          released = true;
          const freed = reservedBytes;
          reservedBytes = 0;
          if (freed > 0) {
            const nextVal = (inFlightBytesByUser.get(userId) ?? 0) - freed;
            if (nextVal <= 0) {
              inFlightBytesByUser.delete(userId);
            } else {
              inFlightBytesByUser.set(userId, nextVal);
            }
          }
          return freed;
        },
      };
    },
  };
}

function isUploadRequestAborted(req: Request): boolean {
  const reqWithFlags = req as Request & { aborted?: boolean; readableAborted?: boolean };
  return Boolean(
    reqWithFlags.aborted ||
      reqWithFlags.readableAborted ||
      (req.destroyed && !req.complete && !req.readableEnded) ||
      (req.socket?.destroyed && !req.complete && !req.readableEnded),
  );
}

function isUploadResponseClosed(res: Response): boolean {
  return Boolean((res.destroyed || res.closed) && !res.writableFinished);
}

function drainAndCloseAbortedUploadStream(req: Request, res: Response): void {
  let discardedBytes = 0;
  const swallowPostSettleError = () => undefined;
  const drainOverflow = (chunk: Buffer | string) => {
    discardedBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
    if (discardedBytes > 2 * 1024 * 1024 && !req.destroyed) {
      req.destroy();
    }
  };
  // Keep an error sink and bounded sink attached while draining/closing the aborted socket
  // so late TCP resets (ECONNRESET) cannot crash the process and the error response delivers cleanly.
  req.on("error", swallowPostSettleError);
  req.once("close", () => {
    req.off("error", swallowPostSettleError);
    req.off("data", drainOverflow);
  });
  req.on("data", drainOverflow);
  req.resume();
  res.once("finish", () => {
    setTimeout(() => {
      if (!req.destroyed) {
        req.destroy();
      }
    }, 1000).unref();
  });
}

export interface MediaRouterOptions {
  store: ConversationStore;
  authService: AuthService;
  mediaSigner: MediaSigningService;
  requireAuth: RequestHandler;
  uploadLimiter?: RequestHandler;
  mediaAccessLimiter?: RequestHandler;
  unauthenticatedIpLimiter?: RequestHandler;
  signedMediaRateLimitKeyMiddleware?: RequestHandler;
  agentService: FalAgentService;
  fetchImpl?: typeof fetch;
  demoAgentService?: DemoAgentService;
  cloudflareService?: CloudflareImageService | null;
  maxUserUploadStorageBytes?: number;
  maxVideoUploadBytes?: number;
  maxConcurrentVideoUploads?: number;
  uploadTracker?: UploadInFlightTracker;
  uploadStreamTimeoutMs?: number;
}

export function createMediaRouter(options: MediaRouterOptions) {
  const {
    store,
    authService,
    mediaSigner,
    requireAuth,
    uploadLimiter = (_req, _res, next) => next(),
    mediaAccessLimiter = (_req, _res, next) => next(),
    unauthenticatedIpLimiter = (_req, _res, next) => next(),
    signedMediaRateLimitKeyMiddleware = (_req, _res, next) => next(),
    agentService,
    fetchImpl = fetch,
    demoAgentService = defaultDemoAgentService,
    cloudflareService = defaultCloudflareImageService,
    maxUserUploadStorageBytes = env.maxUserUploadStorageBytes,
    maxVideoUploadBytes = env.maxVideoUploadBytes,
    maxConcurrentVideoUploads = env.maxConcurrentVideoUploads,
    uploadTracker = createUploadInFlightTracker(),
    uploadStreamTimeoutMs = env.requestTimeoutMs,
  } = options;
  const effectiveMaxVideoUploadBytes = Math.max(0, maxVideoUploadBytes);
  const effectiveMaxConcurrentVideoUploads = Math.max(1, maxConcurrentVideoUploads);
  const maxRawUploadBytes = Math.max(MAX_IMAGE_UPLOAD_BYTES, effectiveMaxVideoUploadBytes);
  let activeVideoUploads = 0;

  const createVideoUploadSlotGuard = () => {
    let acquired = false;
    return {
      tryAcquire(): boolean {
        if (acquired) return true;
        if (activeVideoUploads >= effectiveMaxConcurrentVideoUploads) {
          return false;
        }
        activeVideoUploads += 1;
        acquired = true;
        return true;
      },
      release(): void {
        if (!acquired) return;
        acquired = false;
        activeVideoUploads = Math.max(0, activeVideoUploads - 1);
      },
    };
  };

  const router = Router();

  async function readAndValidateUploadStream(
    req: Request,
    res: Response,
    streamOptions: {
      reservation: UploadInFlightReservation;
      videoSlot: ReturnType<typeof createVideoUploadSlotGuard>;
      existingStorageBytes: number;
      maxStorageBytes: number;
    },
  ): Promise<{ buffer: Buffer; detected: { mediaType: "image" | "video"; mimeType: string } }> {
    return await new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let detected: { mediaType: "image" | "video"; mimeType: string } | null | undefined;
      let settled = false;
      let ended = false;
      let streamTimer: ReturnType<typeof setTimeout> | undefined;

      const swallowPostSettleError = () => undefined;

      const abortStream = (err: HttpError) => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        cleanup();
        drainAndCloseAbortedUploadStream(req, res);
        reject(err);
      };

      const validateDetectedVideoAccess = (): boolean => {
        if (!detected || detected.mediaType !== "video") return true;
        if (effectiveMaxVideoUploadBytes === 0) {
          abortStream(new HttpError(403, "VIDEO_UPLOAD_DISABLED", buildVideoDisabledMessage()));
          return false;
        }
        if (!streamOptions.videoSlot.tryAcquire()) {
          abortStream(
            new HttpError(
              429,
              "UPLOAD_CONCURRENCY_LIMIT",
              "Too many concurrent video uploads are in progress. Please try again shortly.",
            ),
          );
          return false;
        }
        return true;
      };

      const detectHeaderOnIncomingChunk = (bufChunk: Buffer, nextTotalBytes: number): boolean => {
        if (detected !== undefined) return true;
        if (nextTotalBytes < 12) {
          return true;
        }
        const neededFromChunk = Math.max(0, 64 - totalBytes);
        const probeSlice =
          neededFromChunk > 0 ? bufChunk.subarray(0, neededFromChunk) : Buffer.alloc(0);
        const probeBuf =
          chunks.length > 0
            ? Buffer.concat([...chunks, probeSlice], Math.min(nextTotalBytes, 64))
            : probeSlice;
        const match = detectUploadedMediaType(probeBuf);
        if (!match) {
          abortStream(
            new HttpError(
              415,
              "UNSUPPORTED_MEDIA_TYPE",
              "Uploaded file format is not recognized as a supported image or video.",
            ),
          );
          return false;
        }
        detected = match;
        return validateDetectedVideoAccess();
      };

      const finalizeMagicHeaderAtEnd = (): boolean => {
        if (detected !== undefined) return true;
        if (totalBytes === 0) {
          abortStream(new HttpError(400, "VALIDATION_ERROR", "Uploaded media file cannot be empty."));
          return false;
        }
        const probeBuf = Buffer.concat(chunks, Math.min(totalBytes, 64));
        const match = detectUploadedMediaType(probeBuf);
        if (!match) {
          abortStream(
            new HttpError(
              415,
              "UNSUPPORTED_MEDIA_TYPE",
              "Uploaded file format is not recognized as a supported image or video.",
            ),
          );
          return false;
        }
        detected = match;
        return validateDetectedVideoAccess();
      };

      const checkLimitsForBytes = (candidateBytes: number): boolean => {
        if (candidateBytes > maxRawUploadBytes) {
          abortStream(
            new HttpError(
              413,
              "MEDIA_TOO_LARGE",
              "Request payload exceeds the maximum allowed size limit.",
            ),
          );
          return false;
        }
        if (detected) {
          if (detected.mediaType === "video" && effectiveMaxVideoUploadBytes === 0) {
            abortStream(new HttpError(403, "VIDEO_UPLOAD_DISABLED", buildVideoDisabledMessage()));
            return false;
          }
          const typeMax =
            detected.mediaType === "image"
              ? MAX_IMAGE_UPLOAD_BYTES
              : effectiveMaxVideoUploadBytes;
          if (candidateBytes > typeMax) {
            abortStream(
              new HttpError(
                413,
                "MEDIA_TOO_LARGE",
                detected.mediaType === "image"
                  ? "Uploaded image exceeds the 15 MiB limit."
                  : buildVideoLimitMessage(effectiveMaxVideoUploadBytes),
              ),
            );
            return false;
          }
        }
        if (
          !streamOptions.reservation.tryReserveUpTo(
            candidateBytes,
            streamOptions.existingStorageBytes,
            streamOptions.maxStorageBytes,
          )
        ) {
          abortStream(
            new HttpError(
              413,
              "STORAGE_QUOTA_EXCEEDED",
              "Account upload storage limit reached. Delete old conversations to free space.",
            ),
          );
          return false;
        }
        return true;
      };

      const onData = (chunk: Buffer | string) => {
        if (settled) return;
        if (isUploadRequestAborted(req) || isUploadResponseClosed(res)) {
          onAborted();
          return;
        }
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (bufChunk.byteLength === 0) {
          return;
        }
        const nextTotalBytes = totalBytes + bufChunk.byteLength;
        if (nextTotalBytes > maxRawUploadBytes) {
          totalBytes = nextTotalBytes;
          checkLimitsForBytes(nextTotalBytes);
          return;
        }
        if (!detectHeaderOnIncomingChunk(bufChunk, nextTotalBytes)) {
          return;
        }
        if (!checkLimitsForBytes(nextTotalBytes)) {
          return;
        }
        totalBytes = nextTotalBytes;
        chunks.push(bufChunk);
      };

      const onEnd = () => {
        ended = true;
        if (settled) return;
        if (!finalizeMagicHeaderAtEnd()) {
          return;
        }
        if (!detected) {
          abortStream(
            new HttpError(
              415,
              "UNSUPPORTED_MEDIA_TYPE",
              "Uploaded file format is not recognized as a supported image or video.",
            ),
          );
          return;
        }
        if (!checkLimitsForBytes(totalBytes)) {
          return;
        }
        settled = true;
        cleanup();
        const buffer = Buffer.concat(chunks, totalBytes);
        chunks.length = 0;
        resolve({ buffer, detected });
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        cleanup();
        const requestId = (res.locals.requestId as string | undefined) ?? "none";
        console.error(
          `[backend] Upload stream error requestId=${requestId}: ${redactSecrets(err.message || "stream error", { secrets: [env.falKey, env.cloudflareApiToken, env.cloudflareAccountId, env.authSecret, env.databaseUrl] })}`,
        );
        reject(new HttpError(400, "UPLOAD_STREAM_ERROR", "Upload stream failed before completion."));
      };

      const onAborted = () => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        req.on("error", swallowPostSettleError);
        req.once("close", () => {
          req.off("error", swallowPostSettleError);
        });
        cleanup();
        reject(new HttpError(499, "CLIENT_ABORTED", "Upload request was aborted."));
      };

      const onReqClose = () => {
        if (settled || ended) return;
        if (!req.complete || isUploadRequestAborted(req)) {
          onAborted();
        }
      };

      const onResClose = () => {
        if (settled) return;
        if (isUploadResponseClosed(res)) {
          onAborted();
        }
      };

      const onTimeout = () => {
        abortStream(
          new HttpError(408, "UPLOAD_TIMEOUT", "Upload request timed out before completion."),
        );
      };

      const cleanup = () => {
        if (streamTimer) {
          clearTimeout(streamTimer);
          streamTimer = undefined;
        }
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("aborted", onAborted);
        req.off("close", onReqClose);
        req.off("timeout", onTimeout);
        res.off("close", onResClose);
      };

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("aborted", onAborted);
      req.on("close", onReqClose);
      req.on("timeout", onTimeout);
      res.on("close", onResClose);

      if (uploadStreamTimeoutMs > 0 && Number.isFinite(uploadStreamTimeoutMs)) {
        streamTimer = setTimeout(onTimeout, uploadStreamTimeoutMs);
        streamTimer.unref();
      }

      if (isUploadRequestAborted(req) || isUploadResponseClosed(res)) {
        onAborted();
      }
    });
  }

  const validateUploadPreflight: RequestHandler = async (req, res, next) => {
    try {
      if (isUploadRequestAborted(req) || isUploadResponseClosed(res)) {
        throw new HttpError(499, "CLIENT_ABORTED", "Upload request was aborted.");
      }

      const user = getAuthenticatedUser(res);
      const query = res.locals.validatedQuery as z.infer<typeof uploadQuerySchema>;

      await assertOwnedConversation(store, query.conversationId, user.id);
      if (isUploadRequestAborted(req) || isUploadResponseClosed(res)) {
        throw new HttpError(499, "CLIENT_ABORTED", "Upload request was aborted.");
      }

      const headerContentType =
        (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!isAllowedUploadHeaderContentType(headerContentType)) {
        throw new HttpError(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Only PNG, JPEG, WebP, GIF images and MP4, WebM, MOV videos are supported.",
        );
      }
      if (
        ALLOWED_VIDEO_UPLOAD_MIME_TYPES.has(headerContentType) &&
        effectiveMaxVideoUploadBytes === 0
      ) {
        throw new HttpError(403, "VIDEO_UPLOAD_DISABLED", buildVideoDisabledMessage());
      }

      const rawLength = req.headers["content-length"];
      let declaredLength: number | undefined;
      if (rawLength !== undefined) {
        const parsedLength = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
        if (!Number.isInteger(parsedLength) || parsedLength < 0) {
          throw new HttpError(400, "VALIDATION_ERROR", "Invalid Content-Length header.");
        }
        if (parsedLength === 0) {
          throw new HttpError(400, "VALIDATION_ERROR", "Uploaded media file cannot be empty.");
        }
        declaredLength = parsedLength;

        if (
          ALLOWED_IMAGE_UPLOAD_MIME_TYPES.has(headerContentType) &&
          parsedLength > MAX_IMAGE_UPLOAD_BYTES
        ) {
          throw new HttpError(413, "MEDIA_TOO_LARGE", "Uploaded image exceeds the 15 MiB limit.");
        }
        if (
          ALLOWED_VIDEO_UPLOAD_MIME_TYPES.has(headerContentType) &&
          parsedLength > effectiveMaxVideoUploadBytes
        ) {
          throw new HttpError(
            413,
            "MEDIA_TOO_LARGE",
            buildVideoLimitMessage(effectiveMaxVideoUploadBytes),
          );
        }
        if (parsedLength > maxRawUploadBytes) {
          throw new HttpError(
            413,
            "MEDIA_TOO_LARGE",
            "Request payload exceeds the maximum allowed size limit.",
          );
        }
      }

      const existingBytes = await store.getUserUploadTotalBytes(user.id);
      if (isUploadRequestAborted(req) || isUploadResponseClosed(res)) {
        throw new HttpError(499, "CLIENT_ABORTED", "Upload request was aborted.");
      }

      const inFlightBytes = uploadTracker.getInFlightBytes(user.id);
      const minProjectedBytes = declaredLength ?? 1;
      if (existingBytes + inFlightBytes + minProjectedBytes > maxUserUploadStorageBytes) {
        throw new HttpError(
          413,
          "STORAGE_QUOTA_EXCEEDED",
          "Account upload storage limit reached. Delete old conversations to free space.",
        );
      }

      res.locals.uploadPreflight = {
        existingBytes,
        declaredLength,
      };
      next();
    } catch (err) {
      next(err);
    }
  };

  router.post(
    "/upload",
    unauthenticatedIpLimiter,
    requireAuth,
    mediaAccessLimiter,
    uploadLimiter,
    validateQuery(uploadQuerySchema),
    validateUploadPreflight,
    async (req: Request, res: Response, next) => {
      const user = getAuthenticatedUser(res);
      const query = res.locals.validatedQuery as z.infer<typeof uploadQuerySchema>;
      const preflight = (res.locals.uploadPreflight as
        | { existingBytes: number; declaredLength?: number }
        | undefined) ?? { existingBytes: await store.getUserUploadTotalBytes(user.id) };

      const reservation = uploadTracker.createReservation(user.id);
      const videoSlot = createVideoUploadSlotGuard();

      try {
        if (isUploadRequestAborted(req) || isUploadResponseClosed(res)) {
          throw new HttpError(499, "CLIENT_ABORTED", "Upload request was aborted.");
        }

        const headerContentType =
          (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!isAllowedUploadHeaderContentType(headerContentType)) {
          drainAndCloseAbortedUploadStream(req, res);
          throw new HttpError(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Only PNG, JPEG, WebP, GIF images and MP4, WebM, MOV videos are supported.",
          );
        }
        if (ALLOWED_VIDEO_UPLOAD_MIME_TYPES.has(headerContentType) && effectiveMaxVideoUploadBytes === 0) {
          drainAndCloseAbortedUploadStream(req, res);
          throw new HttpError(403, "VIDEO_UPLOAD_DISABLED", buildVideoDisabledMessage());
        }

        if (
          preflight.declaredLength !== undefined &&
          !reservation.tryReserveUpTo(
            preflight.declaredLength,
            preflight.existingBytes,
            maxUserUploadStorageBytes,
          )
        ) {
          drainAndCloseAbortedUploadStream(req, res);
          throw new HttpError(
            413,
            "STORAGE_QUOTA_EXCEEDED",
            "Account upload storage limit reached. Delete old conversations to free space.",
          );
        }

        const { buffer, detected } = await readAndValidateUploadStream(req, res, {
          reservation,
          videoSlot,
          existingStorageBytes: preflight.existingBytes,
          maxStorageBytes: maxUserUploadStorageBytes,
        });

        const uploadId = `upl_${randomUUID()}`;
        const filename = sanitizeUploadFilename(req.headers["x-filename"], detected.mimeType);
        const canonicalPreviewUrl = `/api/media/uploads/${query.conversationId}/${uploadId}`;

        const saveResult = await store.saveUploadWithQuota(
          {
            id: uploadId,
            conversationId: query.conversationId,
            userId: user.id,
            mediaType: detected.mediaType,
            mimeType: detected.mimeType,
            filename,
            sizeBytes: buffer.byteLength,
            buffer,
            previewUrl: canonicalPreviewUrl,
            createdAt: new Date().toISOString(),
          },
          maxUserUploadStorageBytes,
        );

        if (!saveResult.ok) {
          if (saveResult.reason === "CONVERSATION_NOT_FOUND") {
            throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
          }
          throw new HttpError(
            413,
            "STORAGE_QUOTA_EXCEEDED",
            "Account upload storage limit reached. Delete old conversations to free space.",
          );
        }

        const signedPreviewUrl = mediaSigner.signUploadUrl({
          userId: user.id,
          conversationId: query.conversationId,
          uploadId,
        });

        res.status(201).json({
          attachment: {
            id: uploadId,
            kind: "upload" as const,
            mediaType: detected.mediaType,
            mimeType: detected.mimeType,
            label: filename,
            previewUrl: signedPreviewUrl,
          },
        });
      } catch (err) {
        next(err);
      } finally {
        videoSlot.release();
        reservation.release();
      }
    },
  );

  router.post(
    "/refresh",
    unauthenticatedIpLimiter,
    requireAuth,
    mediaAccessLimiter,
    validateBody(refreshMediaSchema),
    async (req: Request, res: Response, next) => {
      try {
        const user = getAuthenticatedUser(res);
        const body = req.body as z.infer<typeof refreshMediaSchema>;
        await assertOwnedConversation(store, body.conversationId, user.id);

        if ("uploadId" in body) {
          const upload = await store.getUpload(body.conversationId, user.id, body.uploadId);
          if (!upload) {
            throw new HttpError(404, "UPLOAD_NOT_FOUND", "Uploaded media attachment not found.");
          }
          const previewUrl = mediaSigner.signUploadUrl({
            userId: user.id,
            conversationId: body.conversationId,
            uploadId: body.uploadId,
          });
          res.setHeader("Cache-Control", "no-store");
          res.status(200).json({ previewUrl });
          return;
        }

        const storedArtifact = await store.getArtifact(
          body.conversationId,
          user.id,
          body.artifactId,
        );
        if (!storedArtifact) {
          throw new HttpError(
            404,
            "ARTIFACT_NOT_FOUND",
            "Artifact does not belong to this active conversation.",
          );
        }

        let artifact = storedArtifact.artifact;
        let file = artifact.files[body.fileIndex];
        if (!file) {
          throw new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found.");
        }

        if (isUrlExpiredOrExpiring(file.urlExpiresAt)) {
          try {
            const refreshed = await agentService.retrieveArtifact(artifact.id);
            await store.upsertArtifact(body.conversationId, user.id, refreshed);
            artifact = refreshed;
            file = refreshed.files[body.fileIndex];
            if (!file) {
              throw new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found.");
            }
          } catch (refreshErr) {
            if (refreshErr instanceof HttpError) throw refreshErr;
            throw new HttpError(
              410,
              "ARTIFACT_EXPIRED",
              "Artifact media URL expired upstream and could not be refreshed.",
            );
          }
        }

        const signedArtifact = mediaSigner.signArtifact(user.id, body.conversationId, artifact);
        const signedFile = signedArtifact.files[body.fileIndex];
        if (!signedFile) {
          throw new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found.");
        }

        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({
          previewUrl: signedFile.url,
          downloadUrl: signedFile.downloadUrl,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    "/uploads/:conversationId/:uploadId",
    signedMediaRateLimitKeyMiddleware,
    mediaAccessLimiter,
    async (req, res, next) => {
    try {
      const parsedParams = uploadedAssetParamsSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new HttpError(400, "VALIDATION_ERROR", "Invalid uploaded media parameters.");
      }

      const { conversationId, uploadId } = parsedParams.data;
      const userId = await resolveMediaRequestUserId({
        req,
        authService,
        mediaSigner,
        action: "upload",
        scope: `${conversationId}:${uploadId}`,
      });

      await assertOwnedConversation(store, conversationId, userId);

      const upload = await store.getUpload(conversationId, userId, uploadId);
      if (!upload) {
        throw new HttpError(404, "UPLOAD_NOT_FOUND", "Uploaded media attachment not found.");
      }

      res.setHeader("Content-Type", upload.mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Cache-Control", "private, max-age=300");
      res.setHeader("Accept-Ranges", "bytes");

      const rangeHeader = req.headers.range?.trim();
      if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
        const [startStr, endStr] = rangeHeader.slice("bytes=".length).split("-");
        const total = upload.buffer.byteLength;
        let start: number;
        let end: number;

        if (!startStr && !endStr) {
          res.setHeader("Content-Range", `bytes */${total}`);
          res.status(416).end();
          return;
        }
        if (!startStr) {
          const suffixLength = Number(endStr);
          if (!Number.isFinite(suffixLength) || suffixLength <= 0 || total === 0) {
            res.setHeader("Content-Range", `bytes */${total}`);
            res.status(416).end();
            return;
          }
          start = Math.max(0, total - suffixLength);
          end = total - 1;
        } else {
          start = Number(startStr);
          end = endStr ? Math.min(Number(endStr), total - 1) : total - 1;
          if (
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start < 0 ||
            start >= total ||
            start > end
          ) {
            res.setHeader("Content-Range", `bytes */${total}`);
            res.status(416).end();
            return;
          }
        }

        const chunk = upload.buffer.subarray(start, end + 1);
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
        res.setHeader("Content-Length", String(chunk.byteLength));
        res.send(chunk);
        return;
      }

      res.setHeader("Content-Length", String(upload.buffer.byteLength));
      res.status(200).send(upload.buffer);
    } catch (err) {
      next(err);
    }
  });

  router.get(
    "/assets/:conversationId/:artifactId/:fileIndex",
    signedMediaRateLimitKeyMiddleware,
    mediaAccessLimiter,
    async (req, res, next) => {
    try {
      const parsedParams = generatedAssetParamsSchema.safeParse(req.params);
      if (!parsedParams.success) {
        throw new HttpError(400, "VALIDATION_ERROR", "Invalid media asset parameters.");
      }

      const { conversationId, artifactId, fileIndex } = parsedParams.data;
      const userId = await resolveMediaRequestUserId({
        req,
        authService,
        mediaSigner,
        action: "asset",
        scope: `${conversationId}:${artifactId}:${fileIndex}`,
      });

      await assertOwnedConversation(store, conversationId, userId);

      const storedArtifact = await store.getArtifact(conversationId, userId, artifactId);
      if (!storedArtifact) {
        throw new HttpError(
          404,
          "ARTIFACT_NOT_FOUND",
          "Artifact does not belong to this active conversation.",
        );
      }

      const dbAsset = await store.getGeneratedAsset(conversationId, userId, artifactId, fileIndex);
      const memAsset = dbAsset
        ? undefined
        : cloudflareService?.resolveGeneratedAsset(conversationId, artifactId, fileIndex);
      const generated = dbAsset ?? memAsset;

      if (!generated) {
        throw new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found.");
      }

      res.setHeader("Content-Type", generated.mimeType);
      res.setHeader("Content-Length", String(generated.buffer.byteLength));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Cache-Control", "private, max-age=300");
      applySvgSandboxCsp(res, generated.mimeType);
      res.status(200).send(generated.buffer);
    } catch (err) {
      next(err);
    }
  });

  router.get(
    "/download",
    signedMediaRateLimitKeyMiddleware,
    mediaAccessLimiter,
    validateQuery(downloadQuerySchema),
    async (req, res, next) => {
    try {
      const query = res.locals.validatedQuery as z.infer<typeof downloadQuerySchema>;
      const userId = await resolveMediaRequestUserId({
        req,
        authService,
        mediaSigner,
        action: "download",
        scope: `${query.conversationId}:${query.artifactId}:${query.fileIndex}`,
      });

      const conversation = await assertOwnedConversation(store, query.conversationId, userId);

      const storedArtifact = await store.getArtifact(query.conversationId, userId, query.artifactId);
      if (!storedArtifact) {
        throw new HttpError(
          404,
          "ARTIFACT_NOT_FOUND",
          "Artifact does not belong to this active conversation.",
        );
      }

      let artifact = storedArtifact.artifact;
      let file = artifact.files[query.fileIndex];
      if (!file) {
        throw new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found.");
      }

      if (conversation.mode === "demo") {
        const memDemoAsset = demoAgentService.resolveArtifactAsset(artifact.id, query.fileIndex);
        const persistedDemoAsset =
          !memDemoAsset && storedArtifact.demoAssetKey
            ? getDemoAssetByKey(storedArtifact.demoAssetKey)
            : undefined;
        const demoAsset = memDemoAsset ?? persistedDemoAsset;

        if (!demoAsset) {
          throw new HttpError(
            403,
            "DISALLOWED_DEMO_ASSET",
            "Artifact is not a recognized allowlisted Demo Sample.",
          );
        }

        const fileStats = await stat(demoAsset.filePath);
        res.setHeader("Content-Type", demoAsset.mimeType);
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${demoAsset.downloadFilename}"`,
        );
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        applySvgSandboxCsp(res, demoAsset.mimeType);
        res.setHeader("Content-Length", String(fileStats.size));
        await pipeline(createReadStream(demoAsset.filePath), res);
        return;
      }

      const dbAsset = await store.getGeneratedAsset(
        query.conversationId,
        userId,
        artifact.id,
        query.fileIndex,
      );
      const memCfAsset = dbAsset
        ? undefined
        : cloudflareService?.resolveGeneratedAsset(query.conversationId, artifact.id, query.fileIndex);
      const cloudflareAsset = dbAsset ?? memCfAsset;

      if (cloudflareAsset) {
        const filename = buildSafeFilename(artifact.id, cloudflareAsset.mimeType, query.fileIndex);
        res.setHeader("Content-Type", cloudflareAsset.mimeType);
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        applySvgSandboxCsp(res, cloudflareAsset.mimeType, file.mimeType);
        res.setHeader("Content-Length", String(cloudflareAsset.buffer.byteLength));
        res.status(200).send(cloudflareAsset.buffer);
        return;
      }

      if (isUrlExpiredOrExpiring(file.urlExpiresAt)) {
        try {
          const refreshed = await agentService.retrieveArtifact(artifact.id);
          await store.upsertArtifact(query.conversationId, userId, refreshed);
          artifact = refreshed;
          file = refreshed.files[query.fileIndex];
          if (!file || isUrlExpiredOrExpiring(file.urlExpiresAt)) {
            throw new HttpError(410, "ARTIFACT_EXPIRED", "Artifact download URL has expired.");
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(
            410,
            "ARTIFACT_EXPIRED",
            "Artifact download URL expired and could not be refreshed.",
          );
        }
      }

      if (!isAllowedArtifactMediaUrl(file.url)) {
        throw new HttpError(
          403,
          "DISALLOWED_MEDIA_HOST",
          "Artifact URL host or protocol is not permitted for server-side download.",
        );
      }

      const timeoutController = new AbortController();
      const timeoutHandle = setTimeout(() => timeoutController.abort(), DOWNLOAD_TIMEOUT_MS);
      const onClientClose = () => {
        if (!res.writableEnded) {
          timeoutController.abort();
        }
      };
      res.on("close", onClientClose);

      let upstream: globalThis.Response | undefined;
      let streamingStarted = false;
      try {
        upstream = await fetchImpl(file.url, {
          method: "GET",
          redirect: "manual",
          signal: timeoutController.signal,
        });

        // Follow at most one validated HTTPS redirect onto an allowed host.
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get("location");
          await cancelResponseBody(upstream);
          upstream = undefined;
          let resolvedLocation: string | null = null;
          if (location) {
            try {
              resolvedLocation = new URL(location, file.url).toString();
            } catch {
              resolvedLocation = null;
            }
          }
          if (!resolvedLocation || !isAllowedArtifactMediaUrl(resolvedLocation)) {
            throw new HttpError(
              403,
              "DISALLOWED_MEDIA_REDIRECT",
              "Media redirect target is not on an allowed host.",
            );
          }
          upstream = await fetchImpl(resolvedLocation, {
            method: "GET",
            redirect: "error",
            signal: timeoutController.signal,
          });
        }

        if (!upstream.ok || !upstream.body) {
          const status = upstream.status === 404 || upstream.status === 410 ? 410 : 502;
          const upstreamStatus = upstream.status;
          await cancelResponseBody(upstream);
          upstream = undefined;
          throw new HttpError(
            status,
            status === 410 ? "ARTIFACT_EXPIRED" : "MEDIA_FETCH_FAILED",
            status === 410
              ? "Artifact media is no longer available at its upstream URL."
              : `Failed to fetch generated media (${upstreamStatus}).`,
          );
        }

        const rawContentType = upstream.headers.get("content-type") || file.mimeType;
        if (!isAllowedMediaContentType(rawContentType)) {
          await cancelResponseBody(upstream);
          upstream = undefined;
          throw new HttpError(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Upstream asset returned an unexpected content type.",
          );
        }

        const contentLengthHeader = upstream.headers.get("content-length");
        const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
        if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
          await cancelResponseBody(upstream);
          upstream = undefined;
          throw new HttpError(413, "MEDIA_TOO_LARGE", "Media file exceeds maximum download size limit.");
        }

        const filename = buildSafeFilename(artifact.id, rawContentType, query.fileIndex);
        res.setHeader("Content-Type", rawContentType);
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        applySvgSandboxCsp(res, rawContentType, file.mimeType);
        if (Number.isFinite(contentLength) && contentLength > 0) {
          res.setHeader("Content-Length", String(contentLength));
        }

        let bytesTransferred = 0;
        const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
        streamingStarted = true;
        nodeStream.on("data", (chunk: Buffer) => {
          bytesTransferred += chunk.length;
          if (bytesTransferred > MAX_DOWNLOAD_BYTES) {
            nodeStream.destroy(new HttpError(413, "MEDIA_TOO_LARGE", "Media stream exceeded size limit."));
          }
        });

        await pipeline(nodeStream, res);
      } finally {
        clearTimeout(timeoutHandle);
        res.off("close", onClientClose);
        if (!streamingStarted) {
          await cancelResponseBody(upstream);
        }
      }
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpError) {
        next(err);
        return;
      }
      const mapped = mapSdkError(err);
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  return router;
}
