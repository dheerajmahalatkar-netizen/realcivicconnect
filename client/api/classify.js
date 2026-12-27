/**
 * CivicConnect 2.0 - Serverless CLIP ViT-B/32 Image Classification (Vercel)
 * Calls Hugging Face Inference API (openai/clip-vit-base-patch32) using server-side HF_TOKEN.
 * Never fabricates predictions or scores when HF_TOKEN is missing or inference fails.
 */

const CATEGORY_MAP = [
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

const CONFIDENCE_THRESHOLD = 0.28;

function validateMagicBytes(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function extractFileFromMultipart(rawBuf, contentType) {
  const match = String(contentType || '').match(/boundary=([^\s;]+)/i);
  if (!match) return null;
  const boundary = `--${match[1].replace(/^"|"$/g, '')}`;
  const rawStr = rawBuf.toString('latin1');
  const parts = rawStr.split(boundary);
  for (const part of parts) {
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd);
    if (!/name="file"/i.test(headers)) continue;
    let body = part.slice(headerEnd + 4);
    if (body.endsWith('\r\n')) body = body.slice(0, -2);
    return Buffer.from(body, 'latin1');
  }
  return null;
}

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

export const config = {
  api: {
    bodyParser: false
  }
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ detail: 'Method not allowed' });

  const hfToken = (process.env.HF_TOKEN || '').trim();
  if (!hfToken) {
    return res.status(503).json({
      detail: 'AI Vision Model requires HF_TOKEN in Vercel environment variables (or VITE_AI_API_URL pointing to the Python CLIP service).'
    });
  }

  try {
    const rawBuf = await readRawBody(req);
    const contentType = req.headers['content-type'] || '';
    let imageBuf = null;

    if (contentType.includes('multipart/form-data')) {
      imageBuf = extractFileFromMultipart(rawBuf, contentType);
    } else if (contentType.includes('application/json')) {
      const parsed = JSON.parse(rawBuf.toString('utf8') || '{}');
      if (parsed.image_base64) {
        imageBuf = Buffer.from(parsed.image_base64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
      }
    } else {
      imageBuf = rawBuf;
    }

    if (!imageBuf || imageBuf.length === 0) {
      return res.status(400).json({ detail: 'Uploaded image file is empty.' });
    }
    if (imageBuf.length > 8 * 1024 * 1024) {
      return res.status(400).json({ detail: 'Image size exceeds maximum limit of 8MB.' });
    }
    if (!validateMagicBytes(imageBuf)) {
      return res.status(400).json({ detail: 'Invalid image file signature. Only JPEG, PNG, or WebP files are accepted.' });
    }

    const started = Date.now();
    const hfRes = await fetch(
      'https://router.huggingface.co/hf-inference/models/openai/clip-vit-base-patch32',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hfToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          inputs: imageBuf.toString('base64'),
          parameters: {
            candidate_labels: CATEGORY_MAP.map((c) => c.prompt)
          }
        })
      }
    );

    if (!hfRes.ok) {
      const errText = await hfRes.text().catch(() => '');
      return res.status(hfRes.status === 503 ? 503 : 502).json({
        detail: hfRes.status === 503
          ? 'CLIP ViT-B/32 model is warming up on Hugging Face Inference. Please retry in a few seconds.'
          : `CLIP inference request failed (HTTP ${hfRes.status}). ${errText.slice(0, 120)}`
      });
    }

    const predictions = await hfRes.json();
    if (!Array.isArray(predictions) || predictions.length === 0) {
      return res.status(502).json({ detail: 'Unexpected response from CLIP inference service.' });
    }

    const mapped = predictions
      .map((p) => {
        const meta = CATEGORY_MAP.find((c) => c.prompt === p.label) || CATEGORY_MAP[CATEGORY_MAP.length - 1];
        return { ...meta, score: Number(p.score || 0) };
      })
      .sort((a, b) => b.score - a.score);

    const top = mapped[0];
    const nonCivic = mapped.find((m) => m.category === 'Other / Uncertain') || { score: 0 };
    const isLowConfidence =
      top.category === 'Other / Uncertain' ||
      top.score < CONFIDENCE_THRESHOLD ||
      (nonCivic.score > 0.24 && top.score - nonCivic.score < 0.1);

    const predicted = isLowConfidence ? 'Other / Uncertain' : top.category;
    const finalMeta = CATEGORY_MAP.find((c) => c.category === predicted) || top;
    const confidence = Number((isLowConfidence && top.category !== 'Other / Uncertain' ? top.score : finalMeta.score ?? top.score).toFixed(4));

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

    return res.status(200).json({
      success: true,
      predicted_category: predicted,
      category_slug: finalMeta.slug,
      category_label: finalMeta.label,
      confidence,
      confidence_percent: Math.round(confidence * 100),
      classification_status: isLowConfidence ? (top.category === 'Other / Uncertain' ? 'uncertain' : 'low_confidence') : 'confident',
      uncertain: isLowConfidence,
      uncertainty_message: isLowConfidence
        ? 'AI could not confidently identify this issue. Please select the category manually.'
        : null,
      inference_ms: Date.now() - started,
      model: 'CLIP ViT-B/32',
      all_scores: allScores,
      alternative_categories: alternatives
    });
  } catch (err) {
    return res.status(500).json({
      detail: err.message || 'Internal error while analysing image.'
    });
  }
}
