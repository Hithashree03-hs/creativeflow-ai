import type { FalModelCatalog } from "../types/chat";

export const DEFAULT_FAL_TEXT_MODEL = "fal-ai/flux/schnell" as const;
export const DEFAULT_FAL_EDIT_MODEL = "google/nano-banana-2.1/edit" as const;

export const FALLBACK_FAL_MODEL_CATALOG: FalModelCatalog = {
  defaultTextModel: DEFAULT_FAL_TEXT_MODEL,
  defaultEditModel: DEFAULT_FAL_EDIT_MODEL,
  videoSupported: false,
  textModels: [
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
  ],
  editModels: [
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
  ],
};

export function resolveFalCatalog(catalog?: FalModelCatalog): FalModelCatalog {
  return catalog ?? FALLBACK_FAL_MODEL_CATALOG;
}
