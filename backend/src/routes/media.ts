import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import express, { Router } from "express";
import { z } from "zod";
import { HttpError } from "../middleware/errorHandler.js";
import { validateQuery } from "../middleware/validate.js";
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

const downloadQuerySchema = z.object({
  conversationId: z.string().uuid(),
  artifactId: z.string().min(1).max(128),
  fileIndex: z.coerce.number().int().min(0).max(20).default(0),
});

const generatedAssetParamsSchema = z.object({
  conversationId: z.string().uuid(),
  artifactId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  fileIndex: z.coerce.number().int().min(0).max(20),
});

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 50 * 1024 * 1024;

const uploadQuerySchema = z.object({
  conversationId: z.string().uuid(),
});

const uploadedAssetParamsSchema = z.object({
  conversationId: z.string().uuid(),
  uploadId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});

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
    const majorBrand = buf.subarray(8, 12).toString("ascii");
    return {
      mediaType: "video",
      mimeType: majorBrand === "qt  " ? "video/quicktime" : "video/mp4",
    };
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
  if (cleaned && cleaned !== "." && cleaned !== "..") {
    return cleaned;
  }
  const ext = MIME_EXTENSIONS[mimeType] ?? "bin";
  return `upload.${ext}`;
}

const ALLOWED_HOST_SUFFIXES = [
  "fal.media",
  "fal.ai",
  "fal.run",
  "storage.googleapis.com",
];

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "model/gltf-binary": "glb",
};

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

export function createDemoAssetsRouter() {
  const router = Router();

  router.get("/assets/:assetKey", async (req, res, next) => {
    try {
      const asset = getDemoAssetByKey(req.params.assetKey);
      if (!asset) {
        throw new HttpError(404, "DEMO_ASSET_NOT_FOUND", "Requested demo asset was not found.");
      }

      res.setHeader("Content-Type", asset.mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Cache-Control", "public, max-age=3600");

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

export function createMediaRouter(
  store: ConversationStore,
  agentService: FalAgentService,
  fetchImpl: typeof fetch = fetch,
  demoAgentService: DemoAgentService = defaultDemoAgentService,
  cloudflareService: CloudflareImageService | null = defaultCloudflareImageService,
) {
  const router = Router();

  router.post(
    "/upload",
    express.raw({ type: "*/*", limit: "52mb" }),
    validateQuery(uploadQuerySchema),
    (req, res, next) => {
      try {
        const query = res.locals.validatedQuery as z.infer<typeof uploadQuerySchema>;
        const conversation = store.get(query.conversationId);
        if (!conversation) {
          throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
        }

        if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0) {
          throw new HttpError(400, "VALIDATION_ERROR", "Uploaded media file cannot be empty.");
        }

        const headerContentType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (
          headerContentType &&
          headerContentType !== "application/octet-stream" &&
          !headerContentType.startsWith("image/") &&
          !headerContentType.startsWith("video/")
        ) {
          throw new HttpError(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Only PNG, JPEG, WebP, GIF images and MP4, WebM, MOV videos are supported.",
          );
        }

        const detected = detectUploadedMediaType(req.body);
        if (!detected) {
          throw new HttpError(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Uploaded file format is not recognized as a supported image or video.",
          );
        }

        const maxBytes =
          detected.mediaType === "image" ? MAX_IMAGE_UPLOAD_BYTES : MAX_VIDEO_UPLOAD_BYTES;
        if (req.body.byteLength > maxBytes) {
          throw new HttpError(
            413,
            "MEDIA_TOO_LARGE",
            detected.mediaType === "image"
              ? "Uploaded image exceeds the 15 MiB limit."
              : "Uploaded video exceeds the 50 MiB limit.",
          );
        }

        const uploadId = `upl_${randomUUID()}`;
        const filename = sanitizeUploadFilename(req.headers["x-filename"], detected.mimeType);
        const previewUrl = `/api/media/uploads/${query.conversationId}/${uploadId}`;

        store.saveUpload({
          id: uploadId,
          conversationId: query.conversationId,
          mediaType: detected.mediaType,
          mimeType: detected.mimeType,
          filename,
          sizeBytes: req.body.byteLength,
          buffer: req.body,
          previewUrl,
          createdAt: new Date().toISOString(),
        });

        res.status(201).json({
          attachment: {
            id: uploadId,
            kind: "upload" as const,
            mediaType: detected.mediaType,
            mimeType: detected.mimeType,
            label: filename,
            previewUrl,
          },
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get("/uploads/:conversationId/:uploadId", (req, res, next) => {
    const parsedParams = uploadedAssetParamsSchema.safeParse(req.params);
    if (!parsedParams.success) {
      next(new HttpError(400, "VALIDATION_ERROR", "Invalid uploaded media parameters."));
      return;
    }

    const { conversationId, uploadId } = parsedParams.data;
    const conversation = store.get(conversationId);
    if (!conversation) {
      next(new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found."));
      return;
    }

    const upload = store.getUpload(conversationId, uploadId);
    if (!upload) {
      next(new HttpError(404, "UPLOAD_NOT_FOUND", "Uploaded media attachment not found."));
      return;
    }

    res.setHeader("Content-Type", upload.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Accept-Ranges", "bytes");

    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
      const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
      const total = upload.buffer.byteLength;
      const start = startStr ? Number(startStr) : 0;
      const end = endStr ? Math.min(Number(endStr), total - 1) : total - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < total) {
        const chunk = upload.buffer.subarray(start, end + 1);
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
        res.setHeader("Content-Length", String(chunk.byteLength));
        res.send(chunk);
        return;
      }
    }

    res.setHeader("Content-Length", String(upload.buffer.byteLength));
    res.status(200).send(upload.buffer);
  });

  router.get("/assets/:conversationId/:artifactId/:fileIndex", (req, res, next) => {
    const parsedParams = generatedAssetParamsSchema.safeParse(req.params);
    if (!parsedParams.success) {
      next(new HttpError(400, "VALIDATION_ERROR", "Invalid media asset parameters."));
      return;
    }

    const { conversationId, artifactId, fileIndex } = parsedParams.data;
    const conversation = store.get(conversationId);
    if (!conversation) {
      next(new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found."));
      return;
    }

    const artifact = store.getArtifact(conversationId, artifactId);
    if (!artifact) {
      next(
        new HttpError(
          404,
          "ARTIFACT_NOT_FOUND",
          "Artifact does not belong to this active conversation.",
        ),
      );
      return;
    }

    const generated = cloudflareService?.resolveGeneratedAsset(
      conversationId,
      artifactId,
      fileIndex,
    );
    if (!generated) {
      next(new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found."));
      return;
    }

    res.setHeader("Content-Type", generated.mimeType);
    res.setHeader("Content-Length", String(generated.buffer.byteLength));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.status(200).send(generated.buffer);
  });

  router.get("/download", validateQuery(downloadQuerySchema), async (req, res, next) => {
    try {
      const query = res.locals.validatedQuery as z.infer<typeof downloadQuerySchema>;
      const conversation = store.get(query.conversationId);
      if (!conversation) {
        throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
      }

      let artifact = store.getArtifact(query.conversationId, query.artifactId);
      if (!artifact) {
        throw new HttpError(
          404,
          "ARTIFACT_NOT_FOUND",
          "Artifact does not belong to this active conversation.",
        );
      }

      let file = artifact.files[query.fileIndex];
      if (!file) {
        throw new HttpError(404, "ARTIFACT_FILE_NOT_FOUND", "Requested artifact file not found.");
      }

      if (conversation.mode === "demo") {
        const demoAsset = demoAgentService.resolveArtifactAsset(artifact.id, query.fileIndex);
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
        res.setHeader("Content-Length", String(fileStats.size));
        await pipeline(createReadStream(demoAsset.filePath), res);
        return;
      }

      const cloudflareAsset = cloudflareService?.resolveGeneratedAsset(
        query.conversationId,
        artifact.id,
        query.fileIndex,
      );
      if (cloudflareAsset) {
        const filename = buildSafeFilename(artifact.id, cloudflareAsset.mimeType, query.fileIndex);
        res.setHeader("Content-Type", cloudflareAsset.mimeType);
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Length", String(cloudflareAsset.buffer.byteLength));
        res.status(200).send(cloudflareAsset.buffer);
        return;
      }

      if (isUrlExpiredOrExpiring(file.urlExpiresAt)) {
        try {
          const refreshed = await agentService.retrieveArtifact(artifact.id);
          store.upsertArtifact(query.conversationId, refreshed);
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

      try {
        let upstream = await fetchImpl(file.url, {
          method: "GET",
          redirect: "manual",
          signal: timeoutController.signal,
        });

        // Follow at most one validated HTTPS redirect onto an allowed host.
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get("location");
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
          throw new HttpError(
            status,
            status === 410 ? "ARTIFACT_EXPIRED" : "MEDIA_FETCH_FAILED",
            status === 410
              ? "Artifact media is no longer available at its upstream URL."
              : `Failed to fetch generated media (${upstream.status}).`,
          );
        }

        const rawContentType = upstream.headers.get("content-type") || file.mimeType;
        if (!isAllowedMediaContentType(rawContentType)) {
          throw new HttpError(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Upstream asset returned an unexpected content type.",
          );
        }

        const contentLengthHeader = upstream.headers.get("content-length");
        const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
        if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
          throw new HttpError(413, "MEDIA_TOO_LARGE", "Media file exceeds maximum download size limit.");
        }

        const filename = buildSafeFilename(artifact.id, rawContentType, query.fileIndex);
        res.setHeader("Content-Type", rawContentType);
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (Number.isFinite(contentLength) && contentLength > 0) {
          res.setHeader("Content-Length", String(contentLength));
        }

        let bytesTransferred = 0;
        const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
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
