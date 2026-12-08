import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AspectRatioPreference } from "../types/agent.js";

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets");

export type DemoAssetKey =
  | "studio-mug"
  | "studio-mug-warm"
  | "cyberpunk-portrait"
  | "coastal-video"
  | "football-video";

export type DemoMatchTier = "strong" | "partial" | "generic_fallback";

export interface DemoAssetProfile {
  summary: string;
  subjects: string[];
  scenes: string[];
  actions: string[];
  styles: string[];
  lighting: string[];
  camera: string[];
  suitableUseCases: string[];
  lexicon: string;
}

export interface DemoAssetMetadata {
  key: DemoAssetKey;
  filename: string;
  filePath: string;
  mimeType: string;
  mediaType: "image" | "video";
  downloadFilename: string;
  producedByLabel: string;
  aspectRatioHint: AspectRatioPreference;
  profile: DemoAssetProfile;
}

const DEMO_MEDIA_ASSETS: Record<DemoAssetKey, DemoAssetMetadata> = {
  "studio-mug": {
    key: "studio-mug",
    filename: "demo-mug.jpg",
    filePath: path.join(ASSETS_DIR, "demo-mug.jpg"),
    mimeType: "image/jpeg",
    mediaType: "image",
    downloadFilename: "creativeflow-demo-studio-mug.jpg",
    producedByLabel: "Demo Sample · Studio Product Photo",
    aspectRatioHint: "4:3",
    profile: {
      summary: "Matte cobalt ceramic coffee mug on travertine stone in soft morning daylight",
      subjects: ["beverage_drinkware", "product_still_life"],
      scenes: ["indoor_studio", "tabletop_stone"],
      actions: ["static_display"],
      styles: ["minimalist", "commercial_photography", "clean_natural"],
      lighting: ["daylight_morning", "soft_shadows", "cool_neutral"],
      camera: ["still_life", "medium_closeup"],
      suitableUseCases: [
        "commercial product photography",
        "ceramic drinkware showcase",
        "minimalist morning tabletop still life",
      ],
      lexicon:
        "cobalt blue matte ceramic coffee mug cup stoneware porcelain pottery bowl travertine stone table slate minimalist product photo morning window sunlight daylight shadows clean studio original cool",
    },
  },
  "studio-mug-warm": {
    key: "studio-mug-warm",
    filename: "demo-mug-warm.jpg",
    filePath: path.join(ASSETS_DIR, "demo-mug-warm.jpg"),
    mimeType: "image/jpeg",
    mediaType: "image",
    downloadFilename: "creativeflow-demo-studio-mug-warm.jpg",
    producedByLabel: "Demo Sample · Golden Hour Lighting Variant",
    aspectRatioHint: "4:3",
    profile: {
      summary: "Steaming ceramic coffee mug on travertine stone in warm golden-hour sunset glow",
      subjects: ["beverage_drinkware", "product_still_life"],
      scenes: ["indoor_studio", "tabletop_stone"],
      actions: ["static_display", "steaming"],
      styles: ["minimalist", "commercial_photography", "cozy_atmospheric"],
      lighting: ["warm_golden_hour", "amber_rim_light", "dark_moody"],
      camera: ["still_life", "medium_closeup"],
      suitableUseCases: [
        "hot coffee beverage photography",
        "golden hour product lighting variant",
        "cozy evening drinkware showcase",
      ],
      lexicon:
        "steaming steam hot black coffee ceramic mug cup golden hour sunset warm warmer amber rim glow cozy bronze evening shadows travertine stone studio product",
    },
  },
  "cyberpunk-portrait": {
    key: "cyberpunk-portrait",
    filename: "demo-portrait.jpg",
    filePath: path.join(ASSETS_DIR, "demo-portrait.jpg"),
    mimeType: "image/jpeg",
    mediaType: "image",
    downloadFilename: "creativeflow-demo-tokyo-portrait.jpg",
    producedByLabel: "Demo Sample · Editorial Portrait",
    aspectRatioHint: "3:4",
    profile: {
      summary: "Editorial fashion model in iridescent rain jacket on a neon-lit wet city street at dusk",
      subjects: ["fashion_apparel", "human_person"],
      scenes: ["urban_city", "street_alley"],
      actions: ["posing", "standing"],
      styles: ["editorial_fashion", "futuristic_cyberpunk", "film_35mm"],
      lighting: ["night_dusk", "neon_glow", "rain_reflections"],
      camera: ["portrait_vertical", "shallow_bokeh"],
      suitableUseCases: [
        "editorial fashion model portrait",
        "streetwear or runway apparel lookbook",
        "futuristic neon urban night scene",
      ],
      lexicon:
        "editorial fashion model person woman runway streetwear outfit iridescent holographic rain jacket hoodie urban city street alley skyline neon signs glowing night dusk blue hour wet pavement reflections 35mm film grain bokeh portrait",
    },
  },
  "coastal-video": {
    key: "coastal-video",
    filename: "demo-coastal.mp4",
    filePath: path.join(ASSETS_DIR, "demo-coastal.mp4"),
    mimeType: "video/mp4",
    mediaType: "video",
    downloadFilename: "creativeflow-demo-coastal-cliffs.mp4",
    producedByLabel: "Demo Sample · Coastal Motion Video",
    aspectRatioHint: "16:9",
    profile: {
      summary: "Aerial drone motion gliding over misty emerald sea cliffs and ocean waves at sunset",
      subjects: ["coastal_ocean", "nature_water_forest"],
      scenes: ["outdoor_nature", "ocean_coast", "cliffs_terrain"],
      actions: ["gliding_flight", "flowing_waves"],
      styles: ["cinematic_scenic", "photorealistic_nature"],
      lighting: ["warm_golden_hour", "misty_atmosphere", "daylight_morning"],
      camera: ["aerial_drone", "sweeping_motion"],
      suitableUseCases: [
        "aerial drone coastal landscape",
        "ocean waves and sea cliffs footage",
        "scenic outdoor emerald nature and water motion",
      ],
      lexicon:
        "cinematic aerial drone footage video gliding flying misty mist emerald green lush cliffs rock waterfall cascade ocean sea seaside waves water shoreline coast coastline beach horizon golden hour sunset clouds nature landscape",
    },
  },
  "football-video": {
    key: "football-video",
    filename: "demo-football.mp4",
    filePath: path.join(ASSETS_DIR, "demo-football.mp4"),
    mimeType: "video/mp4",
    mediaType: "video",
    downloadFilename: "creativeflow-demo-football-match.mp4",
    producedByLabel: "Demo Sample · Football Stadium Motion Video",
    aspectRatioHint: "16:9",
    profile: {
      summary: "Night stadium football match motion sequence under floodlights with shot into goal",
      subjects: ["sports_football"],
      scenes: ["sports_stadium", "outdoor_turf_field"],
      actions: ["kicking_scoring", "diving_action", "fast_motion"],
      styles: ["sports_broadcast", "dynamic_action"],
      lighting: ["night_dusk", "stadium_floodlights"],
      camera: ["broadcast_tracking", "pan_and_zoom"],
      suitableUseCases: [
        "football or soccer match highlights",
        "stadium goal scoring clip",
        "night sports broadcast action",
      ],
      lexicon:
        "football soccer futsal footballer goalkeeper goalie striker midfielder referee match game goal goalpost net kick kickoff penalty corner pitch turf grass field stadium arena stands crowd floodlights night broadcast video clip action",
    },
  },
};

export const DEMO_ASSET_KEY_PATTERN = /^[a-z0-9-]+$/;

/**
 * Look up a Demo Mode sample asset exclusively from the fixed allowlist.
 * Never accepts filesystem paths or arbitrary filenames.
 */
export function getDemoAssetByKey(assetKey: string): DemoAssetMetadata | undefined {
  if (!DEMO_ASSET_KEY_PATTERN.test(assetKey)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(DEMO_MEDIA_ASSETS, assetKey)) {
    return undefined;
  }
  return DEMO_MEDIA_ASSETS[assetKey as DemoAssetKey];
}

export function listDemoAssets(): DemoAssetMetadata[] {
  return Object.values(DEMO_MEDIA_ASSETS);
}

type ConceptDimension = "subject" | "scene" | "action" | "style" | "lighting" | "camera";

interface ConceptDefinition {
  id: string;
  dimension: ConceptDimension;
  /** Whether this concept identifies a specific subject/setting domain that must be supported to avoid generic fallback. */
  isSpecificDomain?: boolean;
  phrases?: string[];
  tokens: string[];
}

const CONCEPT_ONTOLOGY: ConceptDefinition[] = [
  // Multi-word and distinct subject/setting domains (including domains NOT covered by bundled assets)
  {
    id: "animal_pet",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["golden retriever", "german shepherd", "border collie", "polar bear"],
    tokens: [
      "dog",
      "puppy",
      "retriever",
      "labrador",
      "poodle",
      "canine",
      "cat",
      "kitten",
      "feline",
      "horse",
      "pony",
      "bird",
      "eagle",
      "owl",
      "lion",
      "tiger",
      "bear",
      "wolf",
      "fox",
      "deer",
      "elephant",
      "pet",
      "animal",
      "wildlife",
      "creature",
      "dragon",
    ],
  },
  {
    id: "park_outdoor_leisure",
    dimension: "scene",
    isSpecificDomain: true,
    phrases: ["dog park", "city park", "public park", "green lawn"],
    tokens: ["park", "meadow", "lawn", "playground", "garden", "yard", "picnic", "trail"],
  },
  {
    id: "culinary_food",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["preparing food", "cooking food", "fine dining", "fast food"],
    tokens: [
      "chef",
      "cook",
      "bake",
      "bakery",
      "food",
      "meal",
      "dish",
      "cuisine",
      "culinary",
      "recipe",
      "restaurant",
      "kitchen",
      "bistro",
      "diner",
      "dining",
      "pizza",
      "pasta",
      "ramen",
      "sushi",
      "burger",
      "steak",
      "salad",
      "soup",
      "cake",
      "pastry",
      "bread",
      "dessert",
      "fry",
      "grill",
      "chop",
      "plate",
    ],
  },
  {
    id: "space_cosmos",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["outer space", "deep space", "space station", "milky way", "black hole"],
    tokens: [
      "space",
      "spaceship",
      "spacecraft",
      "starship",
      "rocket",
      "shuttle",
      "astronaut",
      "cosmonaut",
      "planet",
      "mars",
      "moon",
      "galaxy",
      "nebula",
      "cosmos",
      "universe",
      "asteroid",
      "comet",
      "supernova",
      "ufo",
      "orbit",
    ],
  },
  {
    id: "underwater_marine",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["coral reef", "deep sea", "ocean floor", "sea turtle", "under water"],
    tokens: [
      "underwater",
      "submerged",
      "submarine",
      "coral",
      "reef",
      "scuba",
      "snorkel",
      "seabed",
      "aquarium",
      "kelp",
      "jellyfish",
      "octopus",
      "whale",
      "dolphin",
      "shark",
      "fish",
      "clownfish",
      "anemone",
      "dive",
      "diver",
    ],
  },
  {
    id: "abstract_art",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["abstract art", "fluid art", "kinetic loop", "geometric shape", "glass sphere"],
    tokens: [
      "abstract",
      "geometric",
      "fractal",
      "kaleidoscope",
      "psychedelic",
      "mandala",
      "surreal",
      "colorful",
      "rainbow",
      "prism",
      "polygon",
      "sphere",
      "orb",
      "swirl",
      "vortex",
      "generative",
      "translucent",
      "pattern",
    ],
  },
  {
    id: "sports_football",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: [
      "football match",
      "soccer match",
      "football game",
      "soccer game",
      "soccer ball",
      "football pitch",
      "soccer pitch",
      "penalty kick",
      "free kick",
      "corner kick",
      "bicycle kick",
      "penalty shootout",
      "world cup",
      "premier league",
      "champions league",
      "score a goal",
      "scoring a goal",
      "goal celebration",
      "winning goal",
    ],
    tokens: [
      "football",
      "footballer",
      "soccer",
      "futsal",
      "goalkeeper",
      "goalie",
      "striker",
      "midfielder",
      "kickoff",
      "goalpost",
      "fifa",
      "uefa",
    ],
  },
  {
    id: "sports_stadium",
    dimension: "scene",
    isSpecificDomain: true,
    phrases: ["stadium match", "packed stands"],
    tokens: ["stadium", "arena", "pitch", "turf", "bleacher", "scoreboard"],
  },
  {
    id: "sports_other",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["tennis match", "basketball game", "boxing match"],
    tokens: [
      "basketball",
      "tennis",
      "baseball",
      "cricket",
      "golf",
      "hockey",
      "rugby",
      "boxing",
      "volleyball",
      "badminton",
      "surfing",
      "skateboarding",
      "skiing",
      "snowboarding",
      "marathon",
    ],
  },
  {
    id: "vehicles_transport",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["sports car", "race car", "steam train", "bullet train", "fighter jet"],
    tokens: [
      "car",
      "automobile",
      "sedan",
      "suv",
      "motorcycle",
      "motorbike",
      "bicycle",
      "train",
      "locomotive",
      "airplane",
      "aircraft",
      "jet",
      "helicopter",
      "yacht",
      "sailboat",
      "ship",
      "truck",
    ],
  },
  {
    id: "music_performance",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["rock concert", "live music", "symphony orchestra"],
    tokens: [
      "concert",
      "musician",
      "guitar",
      "piano",
      "violin",
      "drum",
      "singer",
      "band",
      "orchestra",
      "dj",
      "microphone",
    ],
  },
  {
    id: "architecture_interior",
    dimension: "scene",
    isSpecificDomain: true,
    phrases: ["living room", "coffee shop", "art gallery"],
    tokens: [
      "castle",
      "palace",
      "temple",
      "cathedral",
      "church",
      "mosque",
      "cabin",
      "cottage",
      "house",
      "apartment",
      "bedroom",
      "library",
      "museum",
      "office",
      "bridge",
    ],
  },
  {
    id: "beverage_drinkware",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["coffee mug", "ceramic mug", "tea cup", "coffee cup", "espresso cup"],
    tokens: [
      "mug",
      "cup",
      "teacup",
      "coffee",
      "espresso",
      "latte",
      "cappuccino",
      "tea",
      "cocoa",
      "ceramic",
      "porcelain",
      "stoneware",
      "pottery",
      "drinkware",
      "vessel",
      "bowl",
    ],
  },
  {
    id: "product_still_life",
    dimension: "subject",
    phrases: ["product photo", "product shot", "still life", "travertine stone"],
    tokens: ["product", "tabletop", "travertine", "slate", "marble", "merchandise", "craft"],
  },
  {
    id: "tabletop_stone",
    dimension: "scene",
    tokens: ["table", "tabletop", "stone", "counter", "desk", "surface", "travertine", "slate"],
  },
  {
    id: "indoor_studio",
    dimension: "scene",
    tokens: ["studio", "indoor", "window"],
  },
  {
    id: "fashion_apparel",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["fashion model", "fashion show", "rain jacket", "street style", "editorial fashion"],
    tokens: [
      "fashion",
      "runway",
      "catwalk",
      "couture",
      "model",
      "lookbook",
      "outfit",
      "jacket",
      "coat",
      "hoodie",
      "dress",
      "gown",
      "streetwear",
      "apparel",
      "clothing",
      "garment",
    ],
  },
  {
    id: "human_person",
    dimension: "subject",
    tokens: [
      "person",
      "people",
      "human",
      "woman",
      "man",
      "girl",
      "boy",
      "face",
      "character",
      "subject",
      "pedestrian",
      "walker",
    ],
  },
  {
    id: "urban_city",
    dimension: "scene",
    isSpecificDomain: true,
    phrases: ["city at night", "city street", "city skyline", "urban street", "wet pavement"],
    tokens: [
      "city",
      "cityscape",
      "metropolis",
      "skyline",
      "downtown",
      "urban",
      "street",
      "alley",
      "alleyway",
      "avenue",
      "sidewalk",
      "pavement",
      "skyscraper",
      "tokyo",
      "town",
    ],
  },
  {
    id: "futuristic_cyberpunk",
    dimension: "style",
    isSpecificDomain: true,
    phrases: ["sci fi", "science fiction"],
    tokens: [
      "futuristic",
      "future",
      "cyberpunk",
      "scifi",
      "neon",
      "holographic",
      "iridescent",
      "synthwave",
      "dystopian",
      "cyber",
    ],
  },
  {
    id: "coastal_ocean",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["sea cliff", "ocean wave", "coastal cliff", "golden coast"],
    tokens: [
      "coast",
      "coastal",
      "coastline",
      "ocean",
      "sea",
      "seaside",
      "cliff",
      "wave",
      "shore",
      "shoreline",
      "beach",
      "bay",
      "cove",
      "tide",
      "maritime",
    ],
  },
  {
    id: "nature_water_forest",
    dimension: "subject",
    isSpecificDomain: true,
    phrases: ["tropical forest", "rain forest", "emerald cliff"],
    tokens: [
      "waterfall",
      "cascade",
      "rapids",
      "river",
      "stream",
      "creek",
      "lake",
      "forest",
      "rainforest",
      "jungle",
      "woods",
      "woodland",
      "canopy",
      "mountain",
      "valley",
      "canyon",
      "nature",
      "landscape",
      "scenery",
      "wilderness",
      "emerald",
      "mist",
      "misty",
    ],
  },
  {
    id: "outdoor_nature",
    dimension: "scene",
    tokens: ["outdoor", "outside", "horizon", "terrain", "sky", "cloud", "water"],
  },
  // Styles, lighting, actions, camera
  {
    id: "editorial_fashion",
    dimension: "style",
    tokens: ["editorial", "vogue", "stylish", "chic", "aesthetic"],
  },
  {
    id: "film_35mm",
    dimension: "style",
    phrases: ["film grain", "depth of field"],
    tokens: ["35mm", "analog", "film", "grain", "bokeh"],
  },
  {
    id: "minimalist",
    dimension: "style",
    tokens: ["minimal", "minimalist", "simple", "clean", "sleek"],
  },
  {
    id: "cinematic_scenic",
    dimension: "style",
    tokens: ["cinematic", "epic", "scenic", "sweeping", "dramatic"],
  },
  {
    id: "lighting_warm_golden",
    dimension: "lighting",
    phrases: ["golden hour", "sunset light", "warm light", "rim light"],
    tokens: [
      "warm",
      "warmer",
      "warmth",
      "golden",
      "sunset",
      "sunrise",
      "amber",
      "glow",
      "cozy",
      "bronze",
      "steam",
      "steaming",
      "hot",
    ],
  },
  {
    id: "lighting_daylight",
    dimension: "lighting",
    phrases: ["morning light", "window light", "natural light", "soft shadow"],
    tokens: ["morning", "daylight", "daytime", "sunlight", "sunlit", "bright", "crisp", "cool", "original"],
  },
  {
    id: "lighting_night_neon",
    dimension: "lighting",
    phrases: ["at night", "blue hour", "stadium light", "flood light"],
    tokens: [
      "night",
      "nighttime",
      "midnight",
      "dusk",
      "twilight",
      "evening",
      "dark",
      "neon",
      "floodlight",
      "illuminated",
      "rain",
      "rainy",
      "wet",
    ],
  },
  {
    id: "camera_aerial_motion",
    dimension: "camera",
    phrases: ["drone shot", "drone footage", "aerial view", "birds eye"],
    tokens: ["aerial", "drone", "flyover", "overhead", "glide", "panoramic"],
  },
  {
    id: "camera_broadcast_action",
    dimension: "camera",
    phrases: ["slow motion", "tracking shot"],
    tokens: ["broadcast", "tracking", "pan", "zoom", "replay", "slower", "faster"],
  },
  {
    id: "camera_portrait_editorial",
    dimension: "camera",
    tokens: ["portrait", "vertical", "closeup", "headshot"],
  },
  {
    id: "steaming",
    dimension: "action",
    tokens: ["steam", "steaming", "brew", "hot"],
  },
  {
    id: "kicking_scoring",
    dimension: "action",
    tokens: ["kick", "kickoff", "score", "save", "shootout", "dribble", "match"],
  },
  {
    id: "gliding_flight",
    dimension: "action",
    tokens: ["glide", "fly", "sweep", "soar", "float"],
  },
  {
    id: "posing",
    dimension: "action",
    tokens: ["pose", "posing", "stand", "walk", "stride"],
  },
];

const EXPLICIT_VIDEO_WORDS = new Set([
  "video",
  "clip",
  "footage",
  "reel",
  "film",
  "movie",
  "animate",
  "timelapse",
  "hyperlapse",
  "loop",
  "kinetic",
  "cinematography",
  "drone",
  "aerial",
  "flyover",
]);

const EXPLICIT_IMAGE_WORDS = new Set([
  "image",
  "photo",
  "photograph",
  "picture",
  "pic",
  "still",
  "snapshot",
  "portrait",
  "headshot",
  "poster",
  "artwork",
  "illustration",
  "painting",
  "drawing",
  "sketch",
  "wallpaper",
  "render",
]);

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "by",
  "for",
  "to",
  "of",
  "with",
  "from",
  "into",
  "over",
  "under",
  "through",
  "across",
  "around",
  "near",
  "during",
  "before",
  "after",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "my",
  "your",
  "our",
  "make",
  "create",
  "generate",
  "show",
  "give",
  "me",
  "please",
  "can",
  "you",
  "would",
  "like",
  "want",
  "need",
  "now",
  "actually",
  "instead",
  "switch",
  "revise",
  "turn",
  "change",
  "add",
  "more",
  "less",
  "very",
  "really",
  "quite",
  "some",
  "scene",
  "shot",
  "view",
  "style",
  "look",
  "feel",
  "second",
  "seconds",
  "5s",
  "4s",
  "high",
  "quality",
  "detailed",
  "realistic",
  "photorealistic",
  "beautiful",
]);

const SPECIFIC_CONCEPT_IDS = new Set(
  CONCEPT_ONTOLOGY.filter((c) => c.isSpecificDomain).map((c) => c.id),
);

const IRREGULAR_NORMALIZATIONS: Record<string, string> = {
  colour: "color",
  colours: "color",
  colourful: "colorful",
  colouring: "color",
  travelling: "travel",
  travelled: "travel",
  traveling: "travel",
  traveled: "travel",
  cities: "city",
  cliffs: "cliff",
  waves: "wave",
  matches: "match",
  beaches: "beach",
  dishes: "dish",
  boxes: "box",
  puppies: "puppy",
  galaxies: "galaxy",
  stories: "story",
  movies: "movie",
  photos: "photo",
  videos: "video",
  pictures: "picture",
  portraits: "portrait",
  gliding: "glide",
  flying: "fly",
  running: "run",
  walking: "walk",
  preparing: "prepare",
  cooking: "cook",
  baking: "bake",
  making: "make",
  crashing: "crash",
  orbiting: "orbit",
  flowing: "flow",
  falling: "fall",
  kicking: "kick",
  scoring: "score",
  diving: "dive",
  posing: "pose",
  standing: "stand",
  glowing: "glow",
  steaming: "steam",
  shining: "shine",
  swimming: "swim",
  exploring: "explore",
  animated: "animate",
  animation: "animate",
  animations: "animate",
  animating: "animate",
  looping: "loop",
  loops: "loop",
  sweeping: "sweep",
  panning: "pan",
  tracking: "track",
  morphing: "morph",
  floating: "float",
  photographs: "photograph",
  photography: "photograph",
  illustrations: "illustration",
  lighting: "light",
  lights: "light",
  shadows: "shadow",
  reflections: "reflection",
  spaceships: "spaceship",
  restaurants: "restaurant",
  waterfalls: "waterfall",
  forests: "forest",
  reefs: "reef",
  corals: "coral",
  parks: "park",
  models: "model",
  runways: "runway",
  mugs: "mug",
  cups: "cup",
  bowls: "bowl",
  spheres: "sphere",
  shapes: "shape",
  floodlights: "floodlight",
  sunbeams: "sunbeam",
  footballs: "football",
  footballers: "footballer",
  goalkeepers: "goalkeeper",
  goalies: "goalie",
  goalposts: "goalpost",
  rainy: "rain",
  misty: "mist",
  sunny: "sunlight",
};

function normalizeToken(raw: string): string {
  const lower = raw.toLowerCase().replace(/^'+|'+$/g, "");
  if (!lower) return "";
  if (IRREGULAR_NORMALIZATIONS[lower]) {
    return IRREGULAR_NORMALIZATIONS[lower];
  }
  if (lower.length > 4 && lower.endsWith("ies")) {
    return `${lower.slice(0, -3)}y`;
  }
  if (lower.length > 4 && lower.endsWith("es") && !lower.endsWith("ses")) {
    return lower.slice(0, -2);
  }
  if (lower.length > 3 && lower.endsWith("s") && !lower.endsWith("ss")) {
    return lower.slice(0, -1);
  }
  return lower;
}

function tokenizeNormalized(text: string): string[] {
  const rawMatches = text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const normalized: string[] = [];
  for (const raw of rawMatches) {
    const token = normalizeToken(raw);
    if (token) {
      normalized.push(token);
    }
  }
  return normalized;
}

const ASSET_LEXICON_TOKENS: Record<DemoAssetKey, Set<string>> = {
  "studio-mug": new Set(tokenizeNormalized(DEMO_MEDIA_ASSETS["studio-mug"].profile.lexicon)),
  "studio-mug-warm": new Set(tokenizeNormalized(DEMO_MEDIA_ASSETS["studio-mug-warm"].profile.lexicon)),
  "cyberpunk-portrait": new Set(tokenizeNormalized(DEMO_MEDIA_ASSETS["cyberpunk-portrait"].profile.lexicon)),
  "coastal-video": new Set(tokenizeNormalized(DEMO_MEDIA_ASSETS["coastal-video"].profile.lexicon)),
  "football-video": new Set(tokenizeNormalized(DEMO_MEDIA_ASSETS["football-video"].profile.lexicon)),
};

export interface PromptInterpretation {
  rawPrompt: string;
  normalizedTokens: string[];
  contentTokens: string[];
  requestedMediaType: "image" | "video" | "unspecified";
  mediaTypeExplicit: boolean;
  concepts: Set<string>;
  subjects: string[];
  settings: string[];
  actions: string[];
  styles: string[];
  lighting: string[];
  camera: string[];
  specificDomains: string[];
  isFollowUpRefinement: boolean;
  summary: string;
}

export interface PromptMatchContext {
  lastAssetKey?: DemoAssetKey;
  lastMediaType?: "image" | "video";
  lastMatchTier?: DemoMatchTier;
  lastPrompt?: string;
}

export interface DemoPromptMatchResult {
  asset: DemoAssetMetadata;
  matchTier: DemoMatchTier;
  isGenericFallback: boolean;
  score: number;
  interpretation: PromptInterpretation;
  reason: string;
}

function detectExplicitMediaType(tokens: string[], lowerPrompt: string): "image" | "video" | "unspecified" {
  const hasExplicitVideo =
    tokens.some((t) => EXPLICIT_VIDEO_WORDS.has(t)) ||
    /\b(slow motion|slow-motion|motion sequence|animated clip)\b/i.test(lowerPrompt);

  const hasExplicitImage =
    tokens.some((t) => EXPLICIT_IMAGE_WORDS.has(t)) ||
    /\b(still frame|still image|still photo)\b/i.test(lowerPrompt);

  if (hasExplicitVideo && !hasExplicitImage) {
    return "video";
  }
  if (hasExplicitImage && !hasExplicitVideo) {
    return "image";
  }
  if (hasExplicitVideo && hasExplicitImage) {
    // Handles phrases like "turn this photo into a video" or "portrait video" vs "still frame from a video"
    if (/\b(into a|to a|as a)\s+(photo|photograph|image|still|picture)\b/i.test(lowerPrompt)) {
      return "image";
    }
    return "video";
  }
  return "unspecified";
}

function buildInterpretationSummary(interp: {
  requestedMediaType: "image" | "video" | "unspecified";
  specificDomains: string[];
  styles: string[];
  lighting: string[];
  contentTokens: string[];
}): string {
  const mediaDesc =
    interp.requestedMediaType === "video"
      ? "video/motion"
      : interp.requestedMediaType === "image"
        ? "still image"
        : "flexible image/video";
  const subjectHint =
    interp.specificDomains.length > 0
      ? interp.specificDomains.map((d) => d.replace(/_/g, " ")).join(", ")
      : interp.contentTokens.slice(0, 4).join(", ") || "general brief";
  const styleNotes = [...interp.styles, ...interp.lighting]
    .slice(0, 3)
    .map((s) => s.replace(/_/g, " "));
  return styleNotes.length > 0
    ? `${mediaDesc} · focus: ${subjectHint} (${styleNotes.join(", ")})`
    : `${mediaDesc} · focus: ${subjectHint}`;
}

export function interpretPrompt(
  prompt: string,
  context: PromptMatchContext = {},
): PromptInterpretation {
  const lowerPrompt = prompt.toLowerCase();
  const normalizedTokens = tokenizeNormalized(prompt);
  const normalizedPhraseText = ` ${normalizedTokens.join(" ")} `;

  const consumedIndexes = new Set<number>();
  const matchedConcepts = new Set<string>();

  // Pass 1: Match multi-word phrases first so compounds like "golden retriever"
  // shadow single-word triggers like "golden" (golden-hour lighting).
  for (const def of CONCEPT_ONTOLOGY) {
    for (const phrase of def.phrases ?? []) {
      const phraseTokens = tokenizeNormalized(phrase);
      if (phraseTokens.length === 0) continue;
      const joined = phraseTokens.join(" ");
      if (normalizedPhraseText.includes(` ${joined} `)) {
        matchedConcepts.add(def.id);
        for (let i = 0; i <= normalizedTokens.length - phraseTokens.length; i += 1) {
          let matchesSlice = true;
          for (let j = 0; j < phraseTokens.length; j += 1) {
            if (normalizedTokens[i + j] !== phraseTokens[j]) {
              matchesSlice = false;
              break;
            }
          }
          if (matchesSlice) {
            for (let j = 0; j < phraseTokens.length; j += 1) {
              consumedIndexes.add(i + j);
            }
          }
        }
      }
    }
  }

  // Pass 2: Match individual normalized tokens that were not consumed by a multi-word phrase.
  const tokenToConcepts = new Map<string, string[]>();
  for (const def of CONCEPT_ONTOLOGY) {
    for (const tok of def.tokens) {
      const normTok = normalizeToken(tok);
      const list = tokenToConcepts.get(normTok) ?? [];
      list.push(def.id);
      tokenToConcepts.set(normTok, list);
    }
  }

  normalizedTokens.forEach((tok, idx) => {
    if (consumedIndexes.has(idx)) return;
    const conceptIds = tokenToConcepts.get(tok);
    if (!conceptIds) return;
    for (const id of conceptIds) {
      matchedConcepts.add(id);
    }
  });

  const contentTokens = normalizedTokens.filter(
    (tok) => !STOPWORDS.has(tok) && !EXPLICIT_VIDEO_WORDS.has(tok) && !EXPLICIT_IMAGE_WORDS.has(tok),
  );

  const byDimension = (dim: ConceptDimension): string[] =>
    CONCEPT_ONTOLOGY.filter((c) => c.dimension === dim && matchedConcepts.has(c.id)).map(
      (c) => c.id,
    );

  const subjects = byDimension("subject");
  const settings = byDimension("scene");
  const actions = byDimension("action");
  const styles = byDimension("style");
  const lighting = byDimension("lighting");
  const camera = byDimension("camera");
  const specificDomains = Array.from(matchedConcepts).filter((id) => SPECIFIC_CONCEPT_IDS.has(id));

  const explicitMedia = detectExplicitMediaType(normalizedTokens, lowerPrompt);
  const hasPronounReference = /\b(it|this|that|same|background|lighting|brighter|darker|warmer|cooler|slower|faster|closer)\b/i.test(
    lowerPrompt,
  );
  const hasNewSpecificDomain = specificDomains.length > 0;
  const hasNovelSubjectTokens =
    contentTokens.length > 0 &&
    !hasPronounReference &&
    specificDomains.length === 0 &&
    styles.length === 0 &&
    lighting.length === 0 &&
    camera.length === 0 &&
    actions.length === 0;

  const isFollowUpRefinement = Boolean(
    context.lastAssetKey &&
      !hasNewSpecificDomain &&
      !hasNovelSubjectTokens &&
      (hasPronounReference || lighting.length > 0 || styles.length > 0 || camera.length > 0 || explicitMedia !== "unspecified"),
  );

  const mediaTypeExplicit = explicitMedia !== "unspecified";
  const requestedMediaType: "image" | "video" | "unspecified" = mediaTypeExplicit
    ? explicitMedia
    : isFollowUpRefinement && context.lastMediaType
      ? context.lastMediaType
      : "unspecified";

  return {
    rawPrompt: prompt,
    normalizedTokens,
    contentTokens,
    requestedMediaType,
    mediaTypeExplicit,
    concepts: matchedConcepts,
    subjects,
    settings,
    actions,
    styles,
    lighting,
    camera,
    specificDomains,
    isFollowUpRefinement,
    summary: buildInterpretationSummary({
      requestedMediaType,
      specificDomains,
      styles,
      lighting,
      contentTokens,
    }),
  };
}

interface CandidateEvaluation {
  asset: DemoAssetMetadata;
  score: number;
  matchedPrimaryDomains: string[];
  unsupportedDomains: string[];
  matchedLexiconCount: number;
  matchedContextCount: number;
}

function evaluateAssetForPrompt(
  asset: DemoAssetMetadata,
  interp: PromptInterpretation,
): CandidateEvaluation {
  const { profile } = asset;
  const assetSubjectSet = new Set(profile.subjects);
  const assetSceneSet = new Set(profile.scenes);
  const assetAllConcepts = new Set([
    ...profile.subjects,
    ...profile.scenes,
    ...profile.actions,
    ...profile.styles,
    ...profile.lighting,
    ...profile.camera,
  ]);
  const lexiconSet = ASSET_LEXICON_TOKENS[asset.key];

  let score = 0;
  const matchedPrimaryDomains: string[] = [];
  const unsupportedDomains: string[] = [];

  for (const domain of interp.specificDomains) {
    if (assetSubjectSet.has(domain)) {
      score += 5.0;
      matchedPrimaryDomains.push(domain);
    } else if (assetSceneSet.has(domain) || assetAllConcepts.has(domain)) {
      score += 3.0;
      matchedPrimaryDomains.push(domain);
    } else {
      score -= 4.5;
      unsupportedDomains.push(domain);
    }
  }

  // Generic human_person or product_still_life only adds soft positive weight so unrelated
  // human/object prompts (e.g. "chef" or "astronaut") do not falsely match a fashion portrait.
  for (const subj of interp.subjects) {
    if (SPECIFIC_CONCEPT_IDS.has(subj)) continue;
    if (assetSubjectSet.has(subj)) {
      score += 1.25;
    }
  }

  let matchedContextCount = 0;
  for (const scene of interp.settings) {
    if (SPECIFIC_CONCEPT_IDS.has(scene)) continue;
    if (assetAllConcepts.has(scene)) {
      score += 2.0;
      matchedContextCount += 1;
    }
  }
  for (const light of interp.lighting) {
    if (assetAllConcepts.has(light)) {
      score += 2.2;
      matchedContextCount += 1;
    }
  }
  for (const style of interp.styles) {
    if (SPECIFIC_CONCEPT_IDS.has(style)) continue;
    if (assetAllConcepts.has(style)) {
      score += 1.5;
      matchedContextCount += 1;
    }
  }
  for (const cam of interp.camera) {
    if (assetAllConcepts.has(cam)) {
      score += 1.5;
      matchedContextCount += 1;
    }
  }
  for (const action of interp.actions) {
    if (assetAllConcepts.has(action)) {
      score += 1.5;
      matchedContextCount += 1;
    }
  }

  let matchedLexiconCount = 0;
  for (const tok of interp.contentTokens) {
    if (lexiconSet.has(tok)) {
      matchedLexiconCount += 1;
    }
  }
  score += Math.min(matchedLexiconCount * 1.1, 4.4);

  // Subtle lighting contrast penalty between warm vs morning mug variants so explicit
  // lighting edits cleanly select the matching variant.
  if (asset.key === "studio-mug" && interp.lighting.includes("lighting_warm_golden")) {
    score -= 1.5;
  }
  if (asset.key === "studio-mug-warm" && interp.lighting.includes("lighting_daylight")) {
    score -= 1.5;
  }

  return {
    asset,
    score,
    matchedPrimaryDomains,
    unsupportedDomains,
    matchedLexiconCount,
    matchedContextCount,
  };
}

function selectGenericFallbackAsset(requestedMediaType: "image" | "video" | "unspecified"): DemoAssetMetadata {
  return requestedMediaType === "video"
    ? DEMO_MEDIA_ASSETS["coastal-video"]
    : DEMO_MEDIA_ASSETS["studio-mug"];
}

function describeMatchedReasons(best: CandidateEvaluation): string {
  const parts: string[] = [];
  if (best.matchedPrimaryDomains.length > 0) {
    parts.push(
      `subject/setting alignment (${best.matchedPrimaryDomains.map((d) => d.replace(/_/g, " ")).join(", ")})`,
    );
  }
  if (best.matchedContextCount > 0) {
    parts.push("lighting/style/camera alignment");
  }
  return parts.length > 0 ? parts.join(" and ") : "closest available sample profile";
}

function resolveFollowUpRefinement(
  interp: PromptInterpretation,
  context: PromptMatchContext,
): DemoPromptMatchResult | null {
  if (!interp.isFollowUpRefinement || !context.lastAssetKey) {
    return null;
  }
  const previousAsset = getDemoAssetByKey(context.lastAssetKey);
  if (!previousAsset) {
    return null;
  }

  // Media-type switch on the same subject (e.g. "Turn this into a video" or "Make it a still photo")
  if (interp.mediaTypeExplicit && interp.requestedMediaType !== previousAsset.mediaType) {
    if (context.lastPrompt) {
      const combinedInterp = interpretPrompt(context.lastPrompt, {});
      combinedInterp.requestedMediaType = interp.requestedMediaType;
      combinedInterp.mediaTypeExplicit = true;
      combinedInterp.summary = buildInterpretationSummary(combinedInterp);
      return matchInterpretedPrompt(combinedInterp);
    }
    const fallback = selectGenericFallbackAsset(interp.requestedMediaType);
    return {
      asset: fallback,
      matchTier: "generic_fallback",
      isGenericFallback: true,
      score: 0,
      interpretation: interp,
      reason: `switched format to ${interp.requestedMediaType}; no bundled ${interp.requestedMediaType} asset matches the previous subject`,
    };
  }

  // Preserve mug lighting refinement transitions
  if (
    (previousAsset.key === "studio-mug" || previousAsset.key === "studio-mug-warm") &&
    interp.lighting.includes("lighting_warm_golden")
  ) {
    const warmAsset = DEMO_MEDIA_ASSETS["studio-mug-warm"];
    return {
      asset: warmAsset,
      matchTier: context.lastMatchTier ?? "strong",
      isGenericFallback: (context.lastMatchTier ?? "strong") === "generic_fallback",
      score: 8,
      interpretation: interp,
      reason: "follow-up warm golden-hour lighting refinement",
    };
  }
  if (previousAsset.key === "studio-mug-warm" && interp.lighting.includes("lighting_daylight")) {
    const coolAsset = DEMO_MEDIA_ASSETS["studio-mug"];
    return {
      asset: coolAsset,
      matchTier: context.lastMatchTier ?? "strong",
      isGenericFallback: (context.lastMatchTier ?? "strong") === "generic_fallback",
      score: 8,
      interpretation: interp,
      reason: "follow-up cool morning lighting refinement",
    };
  }

  const tier = context.lastMatchTier ?? "strong";
  return {
    asset: previousAsset,
    matchTier: tier,
    isGenericFallback: tier === "generic_fallback",
    score: tier === "generic_fallback" ? 0 : 7,
    interpretation: interp,
    reason:
      tier === "generic_fallback"
        ? "follow-up refinement continuing generic Demo Sample preview"
        : "follow-up refinement preserving current Demo Sample context",
  };
}

function matchInterpretedPrompt(interp: PromptInterpretation): DemoPromptMatchResult {
  const allAssets = listDemoAssets();
  const candidates =
    interp.mediaTypeExplicit && interp.requestedMediaType !== "unspecified"
      ? allAssets.filter((a) => a.mediaType === interp.requestedMediaType)
      : allAssets;

  const evaluations = candidates
    .map((asset) => evaluateAssetForPrompt(asset, interp))
    .sort((a, b) => b.score - a.score);

  const best = evaluations[0];
  if (!best) {
    const fallback = selectGenericFallbackAsset(interp.requestedMediaType);
    return {
      asset: fallback,
      matchTier: "generic_fallback",
      isGenericFallback: true,
      score: 0,
      interpretation: interp,
      reason: "no bundled demo asset available for requested media type",
    };
  }

  const hasUnsupportedDomain = best.unsupportedDomains.length > 0;
  const hasMatchedSpecificDomain = best.matchedPrimaryDomains.length > 0;

  // Reject matches where the prompt introduces specific domains not represented by the asset,
  // or where completely unfamiliar tokens have no meaningful concept or lexical overlap.
  const hasRelevantMatch =
    !hasUnsupportedDomain &&
    (hasMatchedSpecificDomain || best.matchedLexiconCount >= 2) &&
    best.score >= 4.0;

  if (!hasRelevantMatch) {
    const fallback = selectGenericFallbackAsset(interp.requestedMediaType);
    const missingDesc =
      best.unsupportedDomains.length > 0
        ? best.unsupportedDomains.map((d) => d.replace(/_/g, " ")).join(", ")
        : interp.contentTokens.slice(0, 4).join(", ") || "requested concept";
    return {
      asset: fallback,
      matchTier: "generic_fallback",
      isGenericFallback: true,
      score: best.score,
      interpretation: interp,
      reason: `no bundled sample matches ${missingDesc}`,
    };
  }

  // Classify as "strong" when the asset's primary subjects align strongly without missing setting
  // caveats, or "partial" when it is a thematic / cross-setting closest match.
  const assetSubjectHits = best.matchedPrimaryDomains.filter((d) =>
    best.asset.profile.subjects.includes(d),
  );
  const isStrongMatch =
    assetSubjectHits.length > 0 &&
    best.score >= 6.0 &&
    !interp.concepts.has("nature_water_forest");

  const matchTier: DemoMatchTier = isStrongMatch ? "strong" : "partial";
  return {
    asset: best.asset,
    matchTier,
    isGenericFallback: false,
    score: best.score,
    interpretation: interp,
    reason: describeMatchedReasons(best),
  };
}

/**
 * General-purpose prompt interpreter and Demo asset selector.
 * Analyzes subject, setting, action, style, lighting, camera, and media type across
 * bundled Demo Mode assets and cleanly flags generic fallbacks when no asset is suitable.
 */
export function matchDemoAsset(
  prompt: string,
  context: PromptMatchContext = {},
): DemoPromptMatchResult {
  const interp = interpretPrompt(prompt, context);
  const followUp = resolveFollowUpRefinement(interp, context);
  if (followUp) {
    return followUp;
  }
  return matchInterpretedPrompt(interp);
}

export function isPromptUnderspecified(
  prompt: string,
  interpretation?: PromptInterpretation,
): boolean {
  const words = prompt.trim().split(/\s+/).filter(Boolean);
  if (words.length < 10) {
    return true;
  }
  const interp = interpretation ?? interpretPrompt(prompt);
  const detailCount =
    interp.styles.length + interp.lighting.length + interp.camera.length + interp.actions.length;
  return detailCount === 0;
}
