/**
 * 大模型 API provider（OpenAI 兼容）。
 *
 * 支持两种输入协议：
 *   - openai-images：POST {base}/v1/images/edits（multipart，image + prompt + 可选 mask）
 *   - openai-chat：POST {base}/v1/chat/completions（多模态图片输入，从响应中提取生成的图片）
 *
 * 允许用户把 apiUrl 直接填成完整 endpoint，也允许只填 base（例如 https://api.openai.com/v1）。
 */
import {
  buildComfyMaskPng,
  buildOpenAiMaskPng,
  bufferToDataUrl,
  imageToPng,
  inspectImage,
  mimeForFormat,
  parseImageDataUrl,
} from '../imageOps.mjs';

const DEFAULT_TIMEOUT_MS = 300_000;

export function resolveModelId(model) {
  if (!model) return '';
  const display = typeof model.modelDisplayName === 'string' ? model.modelDisplayName.trim() : '';
  const version = typeof model.primaryVersion === 'string' ? model.primaryVersion.trim() : '';
  if (display && version) return `${display}-${version}`;
  if (display) return display;
  return typeof model.model === 'string' ? model.model.trim() : '';
}

function trimBase(apiUrl) {
  return typeof apiUrl === 'string' ? apiUrl.trim().replace(/\/+$/, '') : '';
}

export function resolveImagesEditsUrl(apiUrl) {
  const base = trimBase(apiUrl);
  if (!base) return '';
  if (/\/images\/edits$/i.test(base)) return base;
  if (/\/images$/i.test(base)) return `${base}/edits`;
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(base)) return `${base}/images/edits`;
  return `${base}/v1/images/edits`;
}

export function resolveChatCompletionsUrl(apiUrl) {
  const base = trimBase(apiUrl);
  if (!base) return '';
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

export function resolveProtocol(model) {
  return model?.protocol === 'openai-chat' ? 'openai-chat' : 'openai-images';
}

function authHeaders(model) {
  const headers = {};
  const key = typeof model?.apiKey === 'string' ? model.apiKey.trim() : '';
  if (key && model?.isLocal !== true) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

export function validateLlmConfig(model) {
  if (!model) return '未找到对应的大模型 API 配置';
  const url = trimBase(model.apiUrl);
  if (!url) return '未配置 API 地址';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'API 地址不是有效的 URL（需以 http:// 或 https:// 开头）';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'API 地址只支持 http:// 或 https://';
  }
  if (!resolveModelId(model)) return '未配置模型名称';
  if (model.isLocal !== true && !(typeof model.apiKey === 'string' && model.apiKey.trim())) {
    return '未配置 API Key（本地部署可勾选「本地服务」后留空）';
  }
  return '';
}

function describeNetworkError(url, error) {
  const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : null;
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null;
  const msg = error instanceof Error ? error.message : String(error);
  if (code === 'ECONNREFUSED') return `无法连接 ${url}（连接被拒绝）`;
  if (code === 'ENOTFOUND') return `无法解析 API 域名 ${url}`;
  if (code === 'ETIMEDOUT') return `连接 ${url} 超时`;
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return `连接 ${url} 超时`;
  return cause instanceof Error && cause.message ? `${msg}（${cause.message}）` : msg;
}

async function fetchWithTimeout(url, init, timeoutMs, label = '大模型 API') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new Error(`${label}请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new Error(describeNetworkError(url, e));
  } finally {
    clearTimeout(timer);
  }
}

function readErrorMessage(json, text) {
  if (json && typeof json === 'object') {
    if (typeof json.error === 'string' && json.error.trim()) return json.error.trim();
    if (json.error && typeof json.error === 'object') {
      const msg = json.error.message || json.error.msg || json.error.code;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
    if (typeof json.message === 'string' && json.message.trim()) return json.message.trim();
    if (typeof json.msg === 'string' && json.msg.trim()) return json.msg.trim();
    if (json.error && typeof json.error === 'string') return json.error;
  }
  const t = typeof text === 'string' ? text.trim() : '';
  return t ? t.slice(0, 400) : '';
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function looksLikeImageUrl(value) {
  return (
    typeof value === 'string' &&
    (value.startsWith('data:image/') || /^https?:\/\/\S+$/i.test(value))
  );
}

function b64ToImageDataUrl(value) {
  let b64 = String(value).trim();
  const m = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/i.exec(b64);
  if (m) b64 = m[1];
  b64 = b64.replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64.slice(0, 128))) return null;
  return `data:image/png;base64,${b64}`;
}

/** 从 Images API / 通用响应中提取第一张可用图片的 data URL。 */
export function extractImagesFromImagesResponse(json) {
  const out = [];
  if (!json || typeof json !== 'object') return out;
  const data = Array.isArray(json.data) ? json.data : Array.isArray(json.images) ? json.images : [];
  for (const item of data) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (item.startsWith('data:image/')) out.push(item);
      else if (looksLikeImageUrl(item)) out.push(item);
      else {
        const b = b64ToImageDataUrl(item);
        if (b) out.push(b);
      }
      continue;
    }
    if (typeof item !== 'object') continue;
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      const b = b64ToImageDataUrl(item.b64_json);
      if (b) out.push(b);
    }
    if (typeof item.base64 === 'string' && item.base64.trim()) {
      const b = b64ToImageDataUrl(item.base64);
      if (b) out.push(b);
    }
    if (typeof item.image === 'string' && item.image.trim()) {
      if (item.image.startsWith('data:image/')) out.push(item.image);
      else if (looksLikeImageUrl(item.image)) out.push(item.image);
    }
    if (typeof item.url === 'string' && item.url.trim()) out.push(item.url.trim());
    if (item.image_url && typeof item.image_url === 'object' && item.image_url.url) {
      out.push(String(item.image_url.url));
    }
  }
  return out;
}

/** 从 Chat Completions 响应中提取图片候选（data URL 或 http URL）。 */
export function extractImagesFromChatResponse(json) {
  const candidates = [];
  const add = (value) => {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (!v) return;
    if (v.startsWith('data:image/')) {
      candidates.push(v);
      return;
    }
    if (/^https?:\/\/\S+$/i.test(v) && /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(v)) {
      candidates.push(v);
      return;
    }
    const b = b64ToImageDataUrl(v);
    if (b) candidates.push(b);
  };
  const addUrlsInText = (value) => {
    if (typeof value !== 'string') return;
    if (value.startsWith('data:image/')) {
      candidates.push(value.trim());
      return;
    }
    // 注意避免对超长 base64 文本反复扫描：长度很大的非 data URL 文本只提取明确 URL。
    const dataRe = /data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g;
    for (const m of value.matchAll(dataRe)) candidates.push(m[0]);
    const mdRe = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
    for (const m of value.matchAll(mdRe)) candidates.push(m[1]);
  };
  const visited = new Set();
  const walk = (node, depth) => {
    if (node == null || depth > 8) return;
    if (typeof node === 'string') {
      if (node.length < 20_000) addUrlsInText(node);
      return;
    }
    if (typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'image_url' && value && typeof value === 'object' && typeof value.url === 'string') {
        add(value.url);
        continue;
      }
      if (key === 'image_url' && typeof value === 'string') {
        add(value);
        continue;
      }
      if (
        (key === 'b64_json' || key === 'b64' || key === 'base64') &&
        typeof value === 'string'
      ) {
        const b = b64ToImageDataUrl(value);
        if (b) candidates.push(b);
        continue;
      }
      if (key === 'url' && typeof value === 'string') {
        if (value.startsWith('data:image/') || (looksLikeImageUrl(value) && /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(value))) {
          candidates.push(value);
        }
        continue;
      }
      if (key === 'images' && Array.isArray(value)) {
        walk(value, depth + 1);
        continue;
      }
      walk(value, depth + 1);
    }
  };
  walk(json, 0);
  // 去重，保持顺序
  return [...new Set(candidates)];
}

async function candidateToDataUrl(candidate, timeoutMs) {
  if (candidate.startsWith('data:image/')) {
    parseImageDataUrl(candidate, '大模型返回图片');
    return candidate;
  }
  if (!/^https?:\/\//i.test(candidate)) {
    throw new Error('返回的图片地址无效');
  }
  const res = await fetchWithTimeout(candidate, { method: 'GET' }, timeoutMs, '下载模型返回图片');
  if (!res.ok) {
    throw new Error(`下载模型返回图片失败 HTTP ${res.status}`);
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.startsWith('text/') || ct.includes('json')) {
    throw new Error('模型返回的图片地址不是图片内容');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await inspectImage(buf, '模型返回图片');
  const mime =
    ct.startsWith('image/') ? ct.split(';')[0].trim() : mimeForFormat((await inspectImage(buf)).format);
  return bufferToDataUrl(buf, mime);
}

async function pickValidImage(candidates, timeoutMs, sourceLabel) {
  const issues = [];
  for (const candidate of candidates.slice(0, 8)) {
    try {
      const image = await candidateToDataUrl(candidate, timeoutMs);
      await inspectImage(parseImageDataUrl(image).buffer, '模型返回图片');
      return image;
    } catch (e) {
      issues.push(e instanceof Error ? e.message : String(e));
    }
  }
  const extra = issues.length ? `（${issues.join('；')}）` : '';
  throw new Error(`${sourceLabel} 中未找到可用的图片${extra}`);
}

async function editViaImagesApi(model, { image, mask, prompt, timeoutMs, background }) {
  const url = resolveImagesEditsUrl(model.apiUrl);
  const imagePng = await imageToPng(image, '输入图片');
  const form = new FormData();
  const modelId = resolveModelId(model);
  if (modelId) form.append('model', modelId);
  form.append('prompt', prompt);
  form.append('image', new Blob([new Uint8Array(imagePng)], { type: 'image/png' }), 'image.png');
  if (mask) {
    const maskPng = await buildOpenAiMaskPng(image, mask);
    form.append('mask', new Blob([new Uint8Array(maskPng)], { type: 'image/png' }), 'mask.png');
  }
  if (background === 'transparent') {
    // 仅 gpt-image 系列等支持；用于抠图等需要透明底的场景。
    form.append('background', 'transparent');
    form.append('output_format', 'png');
  }
  // 不强制 response_format：gpt-image 系列默认返回 b64_json，dall-e 默认返回 url，
  // 两种格式下面都会处理，从而兼容更多 OpenAI 兼容网关。
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { ...authHeaders(model) },
      body: form,
    },
    timeoutMs,
    '大模型 API',
  );
  const text = await res.text().catch(() => '');
  const json = parseJsonSafe(text);
  if (!res.ok) {
    const msg = readErrorMessage(json, text) || `HTTP ${res.status}`;
    throw new Error(`大模型 API 返回错误（HTTP ${res.status}）：${msg}`);
  }
  const candidates = extractImagesFromImagesResponse(json);
  if (!candidates.length) {
    const msg = readErrorMessage(json, text);
    throw new Error(`大模型响应中未找到图片${msg ? `：${msg}` : ''}`);
  }
  return pickValidImage(candidates, timeoutMs, '大模型响应');
}

async function editViaChatApi(model, { image, mask, prompt, timeoutMs, background }) {
  const url = resolveChatCompletionsUrl(model.apiUrl);
  const content = [
    {
      type: 'text',
      text: `${prompt}\n\n请直接返回编辑后的图片（不要只返回文字描述）。${
        background === 'transparent' ? '输出必须为透明背景的 PNG。' : ''
      }`,
    },
    { type: 'image_url', image_url: { url: image } },
  ];
  if (mask) {
    // Chat 协议没有统一的遮罩字段；把白色=待修复的黑白遮罩作为第二张图一并给模型。
    const imgInfo = await inspectImage(parseImageDataUrl(image, '输入图片').buffer, '输入图片');
    const maskPng = await buildComfyMaskPng(mask, imgInfo.width, imgInfo.height);
    const normalizedMask = bufferToDataUrl(maskPng, 'image/png');
    content.push({
      type: 'text',
      text: '第二张图是遮罩：白色区域表示需要去除水印并修复的位置，黑色区域请保持不变。',
    });
    content.push({ type: 'image_url', image_url: { url: normalizedMask } });
  }
  const modelId = resolveModelId(model);
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(model) },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content }],
        stream: false,
      }),
    },
    timeoutMs,
    '大模型 API',
  );
  const text = await res.text().catch(() => '');
  const json = parseJsonSafe(text);
  if (!res.ok) {
    const msg = readErrorMessage(json, text) || `HTTP ${res.status}`;
    throw new Error(`大模型 API 返回错误（HTTP ${res.status}）：${msg}`);
  }
  const candidates = extractImagesFromChatResponse(json);
  if (!candidates.length) {
    const msg = readErrorMessage(json, text);
    throw new Error(
      `Chat 响应中未找到图片。请确认该模型支持图片输出，或切换为 openai-images 协议。${msg ? `接口消息：${msg}` : ''}`,
    );
  }
  return pickValidImage(candidates, timeoutMs, 'Chat 响应');
}

/** 通过大模型 API 编辑图片；返回 PNG data URL（具体格式由宿主统一处理）。 */
export async function editImageWithLlm({ model, image, mask, prompt, timeoutMs, background }) {
  const configError = validateLlmConfig(model);
  if (configError) throw new Error(configError);
  if (!prompt || !String(prompt).trim()) throw new Error('提示词不能为空');
  const protocol = resolveProtocol(model);
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const started = Date.now();
  const resultImage =
    protocol === 'openai-chat'
      ? await editViaChatApi(model, {
          image,
          mask,
          prompt: String(prompt),
          timeoutMs: budget,
          background,
        })
      : await editViaImagesApi(model, {
          image,
          mask,
          prompt: String(prompt),
          timeoutMs: budget,
          background,
        });
  return {
    image: resultImage,
    meta: {
      protocol,
      model: resolveModelId(model),
      endpoint:
        protocol === 'openai-chat'
          ? resolveChatCompletionsUrl(model.apiUrl)
          : resolveImagesEditsUrl(model.apiUrl),
      durationMs: Date.now() - started,
      maskUsed: Boolean(mask),
    },
  };
}

/**
 * 配置检查：不发起计费请求。真实连通性由用户在去水印弹窗中运行验证，
 * 避免设置页测试按钮意外产生费用。
 */
export async function testLlmProvider(model) {
  const error = validateLlmConfig(model);
  if (error) return { ok: false, message: error };
  return {
    ok: true,
    message: `配置完整（${resolveProtocol(model) === 'openai-chat' ? 'Chat' : 'Images'} 协议，模型 ${resolveModelId(model)}）。未发起计费请求，实际连通性请在插件运行中验证。`,
    details: {
      protocol: resolveProtocol(model),
      model: resolveModelId(model),
      endpoint:
        resolveProtocol(model) === 'openai-chat'
          ? resolveChatCompletionsUrl(model.apiUrl)
          : resolveImagesEditsUrl(model.apiUrl),
    },
  };
}
