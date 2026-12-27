export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const hasHfToken = Boolean(process.env.HF_TOKEN && process.env.HF_TOKEN.trim());
  const aiUrl = process.env.VITE_AI_API_URL || process.env.AI_SERVICE_URL || '';

  return res.status(200).json({
    status: hasHfToken || aiUrl ? 'healthy' : 'degraded',
    version: '2.1.0-vercel',
    model_loaded: hasHfToken,
    model_available: hasHfToken,
    model_name: 'openai/clip-vit-base-patch32',
    engine: 'CLIP-ViT-B/32-ZeroShot (HF Inference)',
    confidence_threshold: 0.28,
    clip_model: {
      loaded: hasHfToken,
      model_name: 'openai/clip-vit-base-patch32',
      status: hasHfToken ? 'ready' : 'unavailable',
      error: hasHfToken ? null : 'HF_TOKEN is not configured in Vercel environment variables.'
    },
    authenticity_detector: {
      loaded: false,
      model_name: null,
      status: 'unavailable',
      error: 'Standalone forensic model requires Python microservice; metadata checks only.'
    },
    error: hasHfToken ? null : 'HF_TOKEN is not configured in Vercel environment variables.'
  });
}
