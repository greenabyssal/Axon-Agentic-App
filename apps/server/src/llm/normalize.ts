export function normalizeOpenAiBaseUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  const parsed = new URL(clean);
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (!pathname) {
    return `${clean}/v1/chat/completions`;
  }
  return `${clean}/chat/completions`;
}

export function normalizeAnthropicBaseUrl(baseUrl: string): string {
  const clean = (baseUrl || 'https://api.anthropic.com').trim().replace(/\/+$/, '');
  if (clean.endsWith('/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

export function normalizeGeminiBaseUrl(baseUrl: string, model: string): string {
  const clean = (baseUrl || 'https://generativelanguage.googleapis.com')
    .trim()
    .replace(/\/+$/, '');
  if (clean.includes(':streamGenerateContent')) return clean;
  const normalizedModel = model.trim().replace(/^models\//i, '');
  const encodedModel = encodeURIComponent(normalizedModel);
  if (clean.endsWith('/v1beta')) {
    return `${clean}/models/${encodedModel}:streamGenerateContent?alt=sse`;
  }
  return `${clean}/v1beta/models/${encodedModel}:streamGenerateContent?alt=sse`;
}
