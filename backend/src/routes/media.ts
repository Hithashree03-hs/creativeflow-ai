import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../middleware/errorHandler.js";
import { validateQuery } from "../middleware/validate.js";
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

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120000;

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
) {
  const router = Router();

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
