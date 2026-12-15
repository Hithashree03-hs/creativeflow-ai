import { HttpError } from "../middleware/errorHandler.js";

export const DEFAULT_FAL_TEXT_MODEL = "fal-ai/flux/schnell" as const;
export const DEFAULT_FAL_EDIT_MODEL = "google/nano-banana-2.1/edit" as const;

export const AUTHORIZED_FAL_TEXT_MODEL_IDS = [
  "fal-ai/flux/schnell",
  "fal-ai/flux/dev",
  "google/nano-banana-2.1",
  "openai/gpt-image-2",
] as const;

export const AUTHORIZED_FAL_EDIT_MODEL_IDS = [
  "google/nano-banana-2.1/edit",
  "openai/gpt-image-2/edit",
] as const;

export const ALL_AUTHORIZED_FAL_MODEL_IDS = [
  ...AUTHORIZED_FAL_TEXT_MODEL_IDS,
  ...AUTHORIZED_FAL_EDIT_MODEL_IDS,
] as const;

export type AuthorizedFalTextModelId = (typeof AUTHORIZED_FAL_TEXT_MODEL_IDS)[number];
export type AuthorizedFalEditModelId = (typeof AUTHORIZED_FAL_EDIT_MODEL_IDS)[number];
export type AuthorizedFalModelId = (typeof ALL_AUTHORIZED_FAL_MODEL_IDS)[number];

export interface FalAuthorizedModelInfo {
  id: AuthorizedFalModelId;
  label: string;
  task: "text-to-image" | "image-editing";
  isDefault: boolean;
  pricingTier: "economical" | "higher";
  pricingSummary: string;
  pricingDisclosure: string;
}

export const AUTHORIZED_FAL_TEXT_MODELS: readonly FalAuthorizedModelInfo[] = [
  {
    id: "fal-ai/flux/schnell",
    label: "FLUX.1 [schnell]",
    task: "text-to-image",
    isDefault: true,
    pricingTier: "economical",
    pricingSummary: "$0.003 / megapixel",
    pricingDisclosure: "Economical default ($0.003/MP, rounded up to nearest megapixel).",
  },
  {
    id: "fal-ai/flux/dev",
    label: "FLUX.1 [dev]",
    task: "text-to-image",
    isDefault: false,
    pricingTier: "higher",
    pricingSummary: "$0.025 / megapixel (~8.3x FLUX.1 schnell)",
    pricingDisclosure: "Higher cost: $0.025/MP (~8.3x more expensive than FLUX.1 [schnell]).",
  },
  {
    id: "google/nano-banana-2.1",
    label: "Nano Banana 2.1",
    task: "text-to-image",
    isDefault: false,
    pricingTier: "higher",
    pricingSummary: "Token-billed (~$0.04+/image at 1K)",
    pricingDisclosure:
      "Higher cost: token-billed ($1.764/1M text/image input, $8.823/1M text output, $35.294/1M image output) — substantially higher than FLUX.1 [schnell].",
  },
  {
    id: "openai/gpt-image-2",
    label: "GPT Image 2",
    task: "text-to-image",
    isDefault: false,
    pricingTier: "higher",
    pricingSummary: "Token-billed ($5–$8/1M in, $30/1M img out)",
    pricingDisclosure:
      "Highest cost tier: token-billed ($5.00/1M text in, $8.00/1M image in, $10.00/1M text out, $30.00/1M image out; defaults to high quality).",
  },
] as const;

export const AUTHORIZED_FAL_EDIT_MODELS: readonly FalAuthorizedModelInfo[] = [
  {
    id: "google/nano-banana-2.1/edit",
    label: "Nano Banana 2.1 Edit",
    task: "image-editing",
    isDefault: true,
    pricingTier: "higher",
    pricingSummary: "Token-billed (~$0.041 / 1K edit)",
    pricingDisclosure:
      "Higher cost than FLUX.1 [schnell]: token-billed ($1.764/1M input, $8.823/1M text out, $35.294/1M image out; defaults to 1K).",
  },
  {
    id: "openai/gpt-image-2/edit",
    label: "GPT Image 2 Edit",
    task: "image-editing",
    isDefault: false,
    pricingTier: "higher",
    pricingSummary: "Token-billed ($5–$8/1M in, $30/1M img out)",
    pricingDisclosure:
      "Highest cost tier: token-billed ($5.00/1M text in, $8.00/1M image in, $10.00/1M text out, $30.00/1M image out; defaults to high quality).",
  },
] as const;

const TEXT_MODEL_SET = new Set<string>(AUTHORIZED_FAL_TEXT_MODEL_IDS);
const EDIT_MODEL_SET = new Set<string>(AUTHORIZED_FAL_EDIT_MODEL_IDS);
const ALL_MODEL_SET = new Set<string>(ALL_AUTHORIZED_FAL_MODEL_IDS);

export function isAuthorizedFalTextModel(modelId: string): modelId is AuthorizedFalTextModelId {
  return TEXT_MODEL_SET.has(modelId);
}

export function isAuthorizedFalEditModel(modelId: string): modelId is AuthorizedFalEditModelId {
  return EDIT_MODEL_SET.has(modelId);
}

export function isAuthorizedFalModel(modelId: string): modelId is AuthorizedFalModelId {
  return ALL_MODEL_SET.has(modelId);
}

/**
 * Validates and resolves a text-to-image endpoint against the GoStudio allowlist.
 * Always defaults to economical `fal-ai/flux/schnell` when omitted.
 */
export function resolveAuthorizedFalTextModel(modelId?: string): AuthorizedFalTextModelId {
  if (modelId === undefined || modelId.trim() === "") {
    return DEFAULT_FAL_TEXT_MODEL;
  }
  const cleaned = modelId.trim();
  if (!isAuthorizedFalTextModel(cleaned)) {
    throw new HttpError(
      400,
      "FAL_MODEL_NOT_AUTHORIZED",
      `Model "${cleaned}" is not authorized for fal text-to-image. Allowed models: ${AUTHORIZED_FAL_TEXT_MODEL_IDS.join(", ")}.`,
    );
  }
  return cleaned;
}

/**
 * Validates and resolves an image-editing endpoint against the GoStudio allowlist.
 * Defaults to `google/nano-banana-2.1/edit` when omitted.
 */
export function resolveAuthorizedFalEditModel(modelId?: string): AuthorizedFalEditModelId {
  if (modelId === undefined || modelId.trim() === "") {
    return DEFAULT_FAL_EDIT_MODEL;
  }
  const cleaned = modelId.trim();
  if (!isAuthorizedFalEditModel(cleaned)) {
    throw new HttpError(
      400,
      "FAL_MODEL_NOT_AUTHORIZED",
      `Model "${cleaned}" is not authorized for fal image editing. Allowed editing models: ${AUTHORIZED_FAL_EDIT_MODEL_IDS.join(", ")}.`,
    );
  }
  return cleaned;
}

export function getPublicFalModelCatalog() {
  return {
    defaultTextModel: DEFAULT_FAL_TEXT_MODEL,
    defaultEditModel: DEFAULT_FAL_EDIT_MODEL,
    textModels: AUTHORIZED_FAL_TEXT_MODELS,
    editModels: AUTHORIZED_FAL_EDIT_MODELS,
    videoSupported: false,
  };
}
