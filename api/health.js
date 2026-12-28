export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const hasHfToken = Boolean(process.env.HF_TOKEN && process.env.HF_TOKEN.trim());
  const aiUrl = process.env.VITE_AI_API_URL || process.env.AI_SERVICE_URL || '';
  const modelName = process.env.HF_VLM_MODEL || 'Qwen/Qwen3-VL-8B-Instruct';

  return res.status(200).json({
    status: hasHfToken || aiUrl ? 'healthy' : 'degraded',
    version: '2.2.0-vercel',
    model_loaded: hasHfToken,
    model_available: hasHfToken,
    model_name: modelName,
    engine: 'HF-Inference-Router-VLM',
    confidence_threshold: 0.28,
    clip_model: {
      loaded: hasHfToken,
      model_name: modelName,
      status: hasHfToken ? 'ready' : 'unavailable',
      error: hasHfToken ? null : 'Automated image classification is currently unavailable.'
    },
    authenticity_detector: {
      loaded: false,
      model_name: null,
      status: 'unavailable',
      error: 'Standalone forensic model requires Python microservice; metadata checks only.'
    },
    error: hasHfToken ? null : 'Automated image classification is currently unavailable.'
  });
}
