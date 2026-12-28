/**
 * CivicConnect 2.0 - Serverless Civic Image Classification (Vercel)
 * Uses Hugging Face Inference Providers OpenAI-compatible VLM endpoint (Qwen/Qwen3-VL-8B-Instruct)
 * via server-side HF_TOKEN, since openai/clip-vit-base-patch32 is no longer hosted on hf-inference.
 * Never fabricates predictions or exposes HF_TOKEN.
 */

const CATEGORY_MAP = [
  { category: 'Road Damage', slug: 'road_damage', label: 'Road Damage / Pothole' },
  { category: 'Garbage Overflow', slug: 'garbage_waste', label: 'Garbage / Waste Management' },
  { category: 'Water Leakage', slug: 'water_leakage', label: 'Water Leakage' },
  { category: 'Drainage and Sewage', slug: 'drainage_problems', label: 'Drainage Problems' },
  { category: 'Broken Streetlights', slug: 'damaged_streetlights', label: 'Damaged Streetlights' },
  { category: 'Broken Public Infrastructure', slug: 'broken_infrastructure', label: 'Broken Public Infrastructure' },
  { category: 'Fallen Trees', slug: 'fallen_trees', label: 'Fallen Trees' },
  { category: 'Traffic Signal Problems', slug: 'traffic_signals', label: 'Traffic Signal Problems' },
  { category: 'Other / Uncertain', slug: 'other_civic_issues', label: 'Other Civic Issues' }
];

const CONFIDENCE_THRESHOLD = 0.28;
const HF_VLM_MODEL = process.env.HF_VLM_MODEL || 'Qwen/Qwen3-VL-8B-Instruct';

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
      detail: 'Automated image classification is currently unavailable. Please select the issue category manually.'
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
    const imgFormat = validateMagicBytes(imageBuf);
    if (!imgFormat) {
      return res.status(400).json({ detail: 'Invalid image file signature. Only JPEG, PNG, or WebP files are accepted.' });
    }

    const mimeType = imgFormat === 'png' ? 'image/png' : imgFormat === 'webp' ? 'image/webp' : 'image/jpeg';
    const started = Date.now();
    const hfRes = await fetch('https://router.huggingface.co/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: HF_VLM_MODEL,
        max_tokens: 180,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Classify this civic photograph into exactly one of these categories: ${CATEGORY_MAP.map((c) => c.category).join(', ')}. Reply ONLY with valid JSON: {"category":"<exact category>","confidence":<0.0-1.0>}.`
              },
              {
                type: 'image_url',
                image_url: { url: `data:${mimeType};base64,${imageBuf.toString('base64')}` }
              }
            ]
          }
        ]
      })
    });

    if (!hfRes.ok) {
      console.warn('HF inference error status:', hfRes.status);
      return res.status(503).json({
        detail: hfRes.status === 402
          ? 'Cloud AI inference quota is currently exhausted. Please select the issue category manually.'
          : 'Automated image classification is temporarily unavailable. Please select the issue category manually.'
      });
    }

    const hfJson = await hfRes.json();
    const rawContent = hfJson?.choices?.[0]?.message?.content || '';
    const jsonMatch = String(rawContent).match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.status(502).json({ detail: 'Unexpected response from vision classification service.' });
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const matched = CATEGORY_MAP.find(
      (c) => c.category.toLowerCase() === String(parsed.category || '').trim().toLowerCase()
    ) || CATEGORY_MAP[CATEGORY_MAP.length - 1];

    const rawConf = Math.min(Math.max(Number(parsed.confidence || 0), 0), 1);
    const isLowConfidence = matched.category === 'Other / Uncertain' || rawConf < CONFIDENCE_THRESHOLD;
    const finalMeta = isLowConfidence ? CATEGORY_MAP[CATEGORY_MAP.length - 1] : matched;

    return res.status(200).json({
      success: true,
      predicted_category: finalMeta.category,
      category_slug: finalMeta.slug,
      category_label: finalMeta.label,
      confidence: Number(rawConf.toFixed(4)),
      confidence_percent: Math.round(rawConf * 100),
      classification_status: isLowConfidence ? (matched.category === 'Other / Uncertain' ? 'uncertain' : 'low_confidence') : 'confident',
      uncertain: isLowConfidence,
      uncertainty_message: isLowConfidence
        ? 'AI could not confidently identify this issue. Please select the category manually.'
        : null,
      inference_ms: Date.now() - started,
      model: HF_VLM_MODEL,
      all_scores: { [finalMeta.category]: Number(rawConf.toFixed(4)) },
      alternative_categories: []
    });
  } catch (err) {
    console.error('Serverless classify error:', err.message);
    return res.status(500).json({
      detail: 'Unable to analyse image right now. Please select the issue category manually.'
    });
  }
}
