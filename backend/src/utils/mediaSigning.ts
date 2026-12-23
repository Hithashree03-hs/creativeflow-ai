import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  ChatMessageRecord,
  ConversationRecord,
  MessageAttachment,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
} from "../types/agent.js";

export type MediaSignatureAction = "upload" | "asset" | "demo" | "download";

export interface MediaSigningService {
  signUploadUrl(params: {
    userId: string;
    conversationId: string;
    uploadId: string;
  }): string;
  signGeneratedAssetUrl(params: {
    userId: string;
    conversationId: string;
    artifactId: string;
    fileIndex: number;
  }): string;
  signDemoAssetUrl(params: {
    userId: string;
    conversationId: string;
    assetKey: string;
  }): string;
  signDownloadUrl(params: {
    userId: string;
    conversationId: string;
    artifactId: string;
    fileIndex: number;
  }): string;
  verifySignedParams(params: {
    action: MediaSignatureAction;
    scope: string;
    uid: string | undefined;
    exp: string | undefined;
    sig: string | undefined;
  }): { ok: true; userId: string } | { ok: false; reason: "missing" | "expired" | "invalid" };
  signAttachment(userId: string, conversationId: string, attachment: MessageAttachment): MessageAttachment;
  signArtifact(userId: string, conversationId: string, artifact: NormalizedArtifact): NormalizedArtifact;
  signSnapshot(userId: string, snapshot: NormalizedAgentSnapshot): NormalizedAgentSnapshot;
  signConversation(conversation: ConversationRecord): ConversationRecord;
}

const UPLOAD_PATH_PATTERN = /^\/api\/media\/uploads\/([^/?]+)\/([^/?]+)/;
const ASSET_PATH_PATTERN = /^\/api\/media\/assets\/([^/?]+)\/([^/?]+)\/(\d+)/;
const DEMO_PATH_PATTERN = /^\/api\/demo\/assets\/([^/?]+)/;

function stripQueryAndHash(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  const hIdx = rawUrl.indexOf("#");
  let end = rawUrl.length;
  if (qIdx !== -1) end = Math.min(end, qIdx);
  if (hIdx !== -1) end = Math.min(end, hIdx);
  return rawUrl.slice(0, end);
}

const DELIMITER_CONTROL_PATTERN = /[|\r\n\0]/;
const SCOPE_SEGMENT_INVALID_PATTERN = /[|:\r\n\0]/;

function assertSafeUserId(userId: string): void {
  if (!userId || DELIMITER_CONTROL_PATTERN.test(userId)) {
    throw new Error("Invalid user identifier for media URL signing.");
  }
}

function assertSafeScopeSegment(segment: string, label: string): void {
  if (!segment || SCOPE_SEGMENT_INVALID_PATTERN.test(segment)) {
    throw new Error(`Invalid ${label} for media URL signing.`);
  }
}

function lengthPrefix(value: string): string {
  return `${Buffer.byteLength(value, "utf8")}:${value}`;
}

export function createMediaSigningService(options: {
  secret: string;
  ttlSeconds: number;
}): MediaSigningService {
  const signingKey = createHmac("sha256", options.secret).update("creativeflow-media-url-v1").digest();
  const ttlSeconds = Math.max(60, Math.min(3600, options.ttlSeconds));

  function computeHmac(
    action: MediaSignatureAction,
    userId: string,
    expiresAtSec: number,
    scope: string,
  ): string {
    const payload = `v2|${lengthPrefix(action)}|${lengthPrefix(userId)}|${lengthPrefix(String(expiresAtSec))}|${lengthPrefix(scope)}`;
    return createHmac("sha256", signingKey).update(payload).digest("base64url");
  }

  function appendSignatureParams(
    basePath: string,
    action: MediaSignatureAction,
    userId: string,
    scope: string,
    extraParams?: Record<string, string>,
  ): string {
    assertSafeUserId(userId);
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = computeHmac(action, userId, exp, scope);
    const search = new URLSearchParams({
      ...(extraParams ?? {}),
      uid: userId,
      exp: String(exp),
      sig,
    });
    return `${basePath}?${search.toString()}`;
  }

  function signUploadUrl(params: {
    userId: string;
    conversationId: string;
    uploadId: string;
  }): string {
    assertSafeScopeSegment(params.conversationId, "conversationId");
    assertSafeScopeSegment(params.uploadId, "uploadId");
    const scope = `${params.conversationId}:${params.uploadId}`;
    return appendSignatureParams(
      `/api/media/uploads/${encodeURIComponent(params.conversationId)}/${encodeURIComponent(params.uploadId)}`,
      "upload",
      params.userId,
      scope,
    );
  }

  function signGeneratedAssetUrl(params: {
    userId: string;
    conversationId: string;
    artifactId: string;
    fileIndex: number;
  }): string {
    assertSafeScopeSegment(params.conversationId, "conversationId");
    assertSafeScopeSegment(params.artifactId, "artifactId");
    const scope = `${params.conversationId}:${params.artifactId}:${params.fileIndex}`;
    return appendSignatureParams(
      `/api/media/assets/${encodeURIComponent(params.conversationId)}/${encodeURIComponent(params.artifactId)}/${params.fileIndex}`,
      "asset",
      params.userId,
      scope,
    );
  }

  function signDemoAssetUrl(params: {
    userId: string;
    conversationId: string;
    assetKey: string;
  }): string {
    assertSafeScopeSegment(params.conversationId, "conversationId");
    assertSafeScopeSegment(params.assetKey, "assetKey");
    const scope = `${params.conversationId}:${params.assetKey}`;
    return appendSignatureParams(
      `/api/demo/assets/${encodeURIComponent(params.assetKey)}`,
      "demo",
      params.userId,
      scope,
      { conversationId: params.conversationId },
    );
  }

  function signDownloadUrl(params: {
    userId: string;
    conversationId: string;
    artifactId: string;
    fileIndex: number;
  }): string {
    assertSafeScopeSegment(params.conversationId, "conversationId");
    assertSafeScopeSegment(params.artifactId, "artifactId");
    const scope = `${params.conversationId}:${params.artifactId}:${params.fileIndex}`;
    return appendSignatureParams("/api/media/download", "download", params.userId, scope, {
      conversationId: params.conversationId,
      artifactId: params.artifactId,
      fileIndex: String(params.fileIndex),
    });
  }

  function signInternalUrl(userId: string, conversationId: string, rawUrl: string): string {
    const cleanPath = stripQueryAndHash(rawUrl);

    const decodeSegment = (segment: string): string => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw new Error("Malformed percent-encoding in internal media URL.");
      }
    };

    const uploadMatch = UPLOAD_PATH_PATTERN.exec(cleanPath);
    if (uploadMatch) {
      return signUploadUrl({
        userId,
        conversationId: decodeSegment(uploadMatch[1]),
        uploadId: decodeSegment(uploadMatch[2]),
      });
    }

    const assetMatch = ASSET_PATH_PATTERN.exec(cleanPath);
    if (assetMatch) {
      return signGeneratedAssetUrl({
        userId,
        conversationId: decodeSegment(assetMatch[1]),
        artifactId: decodeSegment(assetMatch[2]),
        fileIndex: Number(assetMatch[3]),
      });
    }

    const demoMatch = DEMO_PATH_PATTERN.exec(cleanPath);
    if (demoMatch) {
      return signDemoAssetUrl({
        userId,
        conversationId,
        assetKey: decodeSegment(demoMatch[1]),
      });
    }

    return rawUrl;
  }

  function signAttachment(
    userId: string,
    conversationId: string,
    attachment: MessageAttachment,
  ): MessageAttachment {
    return {
      ...attachment,
      previewUrl: signInternalUrl(userId, conversationId, attachment.previewUrl),
    };
  }

  function signArtifact(
    userId: string,
    conversationId: string,
    artifact: NormalizedArtifact,
  ): NormalizedArtifact {
    return {
      ...artifact,
      files: artifact.files.map((file, fileIndex) => ({
        ...file,
        url: signInternalUrl(userId, conversationId, file.url),
        downloadUrl: signDownloadUrl({
          userId,
          conversationId,
          artifactId: artifact.id,
          fileIndex,
        }),
      })),
    };
  }

  function signSnapshot(userId: string, snapshot: NormalizedAgentSnapshot): NormalizedAgentSnapshot {
    return {
      ...snapshot,
      artifacts: snapshot.artifacts.map((artifact) =>
        signArtifact(userId, snapshot.conversationId, artifact),
      ),
    };
  }

  function signConversation(conversation: ConversationRecord): ConversationRecord {
    const userId = conversation.userId;
    const messages: ChatMessageRecord[] = conversation.messages.map((msg) => ({
      ...msg,
      ...(msg.attachments
        ? {
            attachments: msg.attachments.map((att) =>
              signAttachment(userId, conversation.id, att),
            ),
          }
        : {}),
      ...(msg.snapshot ? { snapshot: signSnapshot(userId, msg.snapshot) } : {}),
    }));

    return {
      ...conversation,
      messages,
    };
  }

  function verifySignedParams(params: {
    action: MediaSignatureAction;
    scope: string;
    uid: string | undefined;
    exp: string | undefined;
    sig: string | undefined;
  }): { ok: true; userId: string } | { ok: false; reason: "missing" | "expired" | "invalid" } {
    if (!params.uid || !params.exp || !params.sig) {
      return { ok: false, reason: "missing" };
    }
    if (DELIMITER_CONTROL_PATTERN.test(params.uid)) {
      return { ok: false, reason: "invalid" };
    }
    const expNum = Number(params.exp);
    if (!Number.isSafeInteger(expNum) || expNum <= 0) {
      return { ok: false, reason: "invalid" };
    }
    if (expNum < Math.floor(Date.now() / 1000)) {
      return { ok: false, reason: "expired" };
    }

    const expected = computeHmac(params.action, params.uid, expNum, params.scope);
    const expectedBuf = Buffer.from(expected, "utf8");
    const actualBuf = Buffer.from(params.sig, "utf8");
    if (
      expectedBuf.length !== actualBuf.length ||
      !timingSafeEqual(expectedBuf, actualBuf)
    ) {
      return { ok: false, reason: "invalid" };
    }

    return { ok: true, userId: params.uid };
  }

  return {
    signUploadUrl,
    signGeneratedAssetUrl,
    signDemoAssetUrl,
    signDownloadUrl,
    verifySignedParams,
    signAttachment,
    signArtifact,
    signSnapshot,
    signConversation,
  };
}
