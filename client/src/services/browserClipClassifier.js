/**
 * CivicConnect 2.0 - Browser-Side Zero-Shot CLIP ViT-B/32 Fallback Engine
 * Runs genuine OpenAI CLIP ViT-B/32 (Xenova/clip-vit-base-patch32 ONNX) directly
 * in the browser when external Python/API providers are unavailable.
 * Model is initialized once and cached for the session.
 */

const TRANSFORMERS_CDN_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.0';
const CLIP_MODEL_ID = 'Xenova/clip-vit-base-patch32';
const CONFIDENCE_THRESHOLD = 0.28;

const CATEGORY_DEFS = [
  {
    category: 'Road Damage',
    slug: 'road_damage',
    label: 'Road Damage / Pothole',
    prompt: 'a photo of a pothole, asphalt damage, crack, water-filled pothole, or broken damaged road surface'
  },
  {
    category: 'Garbage Overflow',
    slug: 'garbage_waste',
    label: 'Garbage / Waste Management',
    prompt: 'a photo of an overflowing garbage dumpster, trash pile, or roadside plastic waste litter'
  },
  {
    category: 'Water Leakage',
    slug: 'water_leakage',
    label: 'Water Leakage',
    prompt: 'a photo of a burst water pipeline, leaking water pipe, or water spraying from a municipal pipe'
  },
  {
    category: 'Drainage and Sewage',
    slug: 'drainage_problems',
    label: 'Drainage Problems',
    prompt: 'a photo of an open sewage drain, clogged stormwater drainage ditch, or blocked sewer manhole'
  },
  {
    category: 'Broken Streetlights',
    slug: 'damaged_streetlights',
    label: 'Damaged Streetlights',
    prompt: 'a photo of an outdoor street light pole, lamppost, or damaged street lighting fixture'
  },
  {
    category: 'Broken Public Infrastructure',
    slug: 'broken_infrastructure',
    label: 'Broken Public Infrastructure',
    prompt: 'a photo of a broken public bench, damaged bus stop shelter, collapsed railing, or crumbling wall'
  },
  {
    category: 'Fallen Trees',
    slug: 'fallen_trees',
    label: 'Fallen Trees',
    prompt: 'a photo of a fallen tree trunk or large broken tree branches blocking a street'
  },
  {
    category: 'Traffic Signal Problems',
    slug: 'traffic_signals',
    label: 'Traffic Signal Problems',
    prompt: 'a photo of a damaged or broken road traffic light signal pole at an intersection'
  },
  {
    category: 'Other / Uncertain',
    slug: 'other_civic_issues',
    label: 'Other Civic Issues',
    prompt: 'a photo of an ordinary poster, document, person selfie, indoor room, food, or non-civic object'
  }
];

let cachedPipelinePromise = null;

export const isBrowserClipSupported = () =>
  typeof window !== 'undefined' && typeof WebAssembly === 'object' && typeof URL?.createObjectURL === 'function';

async function downscaleImageForClip(file, maxDim = 384) {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return URL.createObjectURL(file);
  }
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch {
    return URL.createObjectURL(file);
  }
}

async function getClipPipeline() {
  if (!cachedPipelinePromise) {
    cachedPipelinePromise = (async () => {
      const { pipeline, env } = await import(/* @vite-ignore */ TRANSFORMERS_CDN_URL);
      if (env) {
        env.allowLocalModels = false;
        env.useBrowserCache = true;
      }
      return await pipeline('zero-shot-image-classification', CLIP_MODEL_ID, {
        dtype: 'q8'
      });
    })().catch((err) => {
      cachedPipelinePromise = null;
      throw err;
    });
  }
  return cachedPipelinePromise;
}

export function preloadBrowserClip() {
  if (isBrowserClipSupported()) {
    getClipPipeline().catch(() => {});
  }
}

export async function classifyImageInBrowser(file) {
  if (!isBrowserClipSupported()) {
    throw new Error('Browser WebAssembly is not available for on-device CLIP classification.');
  }

  const started = performance.now();
  const imageInput = await downscaleImageForClip(file);

  try {
    const classifier = await getClipPipeline();
    const candidateLabels = CATEGORY_DEFS.map((c) => c.prompt);
    const results = await classifier(imageInput, candidateLabels);

    if (!Array.isArray(results) || results.length === 0) {
      throw new Error('Browser CLIP returned empty predictions.');
    }

    const mapped = results
      .map((r) => {
        const meta = CATEGORY_DEFS.find((c) => c.prompt === r.label) || CATEGORY_DEFS[CATEGORY_DEFS.length - 1];
        return { ...meta, score: Number(r.score || 0) };
      })
      .sort((a, b) => b.score - a.score);

    const top = mapped[0];
    const nonCivic = mapped.find((m) => m.category === 'Other / Uncertain') || { score: 0 };
    const isLowConfidence =
      top.category === 'Other / Uncertain' ||
      top.score < CONFIDENCE_THRESHOLD ||
      (nonCivic.score > 0.24 && top.score - nonCivic.score < 0.1);

    const predicted = isLowConfidence ? 'Other / Uncertain' : top.category;
    const finalMeta = CATEGORY_DEFS.find((c) => c.category === predicted) || top;
    const confidence = Number((isLowConfidence && top.category !== 'Other / Uncertain' ? top.score : top.score).toFixed(4));

    const allScores = {};
    for (const m of mapped) {
      allScores[m.category] = Number(m.score.toFixed(4));
    }

    const alternatives = mapped
      .filter((m) => m.category !== predicted)
      .slice(0, 3)
      .map((m) => ({
        category: m.category,
        category_slug: m.slug,
        category_label: m.label,
        confidence: Number(m.score.toFixed(4)),
        confidence_percent: Math.round(m.score * 100)
      }));

    return {
      success: true,
      predicted_category: predicted,
      category_slug: finalMeta.slug,
      category_label: finalMeta.label,
      confidence,
      confidence_percent: Math.round(confidence * 100),
      classification_status: isLowConfidence
        ? (top.category === 'Other / Uncertain' ? 'uncertain' : 'low_confidence')
        : 'confident',
      uncertain: isLowConfidence,
      uncertainty_message: isLowConfidence
        ? 'AI could not confidently identify this issue. Please select the category manually.'
        : null,
      inference_ms: Math.round(performance.now() - started),
      model: 'CLIP ViT-B/32 (On-Device)',
      authenticity_model: null,
      all_scores: allScores,
      alternative_categories: alternatives,
      authenticity: null
    };
  } finally {
    if (typeof imageInput === 'string' && imageInput.startsWith('blob:')) {
      URL.revokeObjectURL(imageInput);
    }
  }
}
