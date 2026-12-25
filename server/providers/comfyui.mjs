/**
 * ComfyUI HTTP API provider。
 *
 * 调用链：
 *   POST /upload/image（输入图与遮罩）
 *   POST /prompt（API 格式工作流）
 *   GET  /history/{prompt_id}（轮询）
 *   GET  /view（下载输出图）
 *
 * 默认工作流使用 ComfyUI 核心节点（CheckpointLoaderSimple / LoadImage /
 * LoadImageMask / CLIPTextEncode / VAEEncodeForInpaint / KSampler / VAEDecode /
 * SaveImage），不需要安装自定义节点。用户也可以在插件里覆盖工作流 JSON。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  buildComfyMaskPng,
  bufferToDataUrl,
  imageToPng,
  inspectImage,
  mimeForFormat,
  parseImageDataUrl,
} from '../imageOps.mjs';

const DEFAULT_TIMEOUT_MS = 600_000;
const POLL_INTERVAL_MS = 800;
const CONNECT_TIMEOUT_MS = 15_000;

function normalizeBaseUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (!raw) throw new Error('未配置 ComfyUI 地址');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('ComfyUI 地址不是有效的 URL（例如 http://127.0.0.1:8188）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('ComfyUI 地址只支持 http:// 或 https://');
  }
  return raw;
}

function authHeaders(config, extra = {}) {
  const headers = { ...extra };
  const key = typeof config?.apiKey === 'string' ? config.apiKey.trim() : '';
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

function describeNetworkError(url, error) {
  const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : null;
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null;
  const msg = error instanceof Error ? error.message : String(error);
  if (code === 'ECONNREFUSED') {
    return `无法连接 ComfyUI（${url}）：连接被拒绝，请确认 ComfyUI 已启动且地址、端口正确`;
  }
  if (code === 'ENOTFOUND') return `无法解析 ComfyUI 域名（${url}）`;
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return `连接 ComfyUI 超时（${url}）`;
  }
  return cause instanceof Error && cause.message ? `${msg}（${cause.message}）` : msg;
}

async function comfyFetch(config, path, init, timeoutMs, label = 'ComfyUI') {
  const base = normalizeBaseUrl(config.baseUrl);
  const url = `${base}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      headers: authHeaders(config, init?.headers || {}),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new Error(`${label}请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new Error(describeNetworkError(url, e));
  } finally {
    clearTimeout(timer);
  }
}

async function readResponseText(res) {
  return res.text().catch(() => '');
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function describeHttpFailure(res, text) {
  const json = parseJsonSafe(text);
  let msg = '';
  if (json && typeof json === 'object') {
    msg =
      (typeof json.error === 'string' ? json.error : json.error?.message) ||
      (typeof json.message === 'string' ? json.message : '') ||
      '';
  }
  if (!msg) {
    const trimmed = (text || '').trim();
    msg = trimmed && !trimmed.startsWith('<') ? trimmed.slice(0, 300) : '';
  }
  return `ComfyUI 返回 HTTP ${res.status}${msg ? `：${msg}` : ''}`;
}

/** 读取 ComfyUI 可用的 Checkpoint 列表（用于自动选择默认模型与设置页提示）。 */
export async function getComfyCheckpoints(config) {
  const tryFetch = async (path) => {
    const res = await comfyFetch(
      config,
      path,
      { method: 'GET' },
      CONNECT_TIMEOUT_MS,
      '读取 ComfyUI 模型列表',
    );
    if (!res.ok) return null;
    const text = await readResponseText(res);
    const json = parseJsonSafe(text);
    if (!json || typeof json !== 'object') return null;
    const node = json.CheckpointLoaderSimple || null;
    if (!node) return null;
    const ckpt = node?.input?.required?.ckpt_name;
    const list = Array.isArray(ckpt) ? ckpt[0] : null;
    if (!Array.isArray(list)) return [];
    return list.filter((x) => typeof x === 'string' && x.trim());
  };

  for (const path of [
    '/object_info/CheckpointLoaderSimple',
    '/object_info',
  ]) {
    try {
      const list = await tryFetch(path);
      if (list !== null) return list;
    } catch (e) {
      if (path === '/object_info/CheckpointLoaderSimple') continue;
      throw e;
    }
  }
  return [];
}

/** 测试 ComfyUI 连通性（只读，不提交工作流）。 */
export async function testComfyUi(config) {
  let base;
  try {
    base = normalizeBaseUrl(config?.baseUrl);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  try {
    const res = await comfyFetch(
      config,
      '/system_stats',
      { method: 'GET' },
      CONNECT_TIMEOUT_MS,
      '测试 ComfyUI 连接',
    );
    const text = await readResponseText(res);
    if (!res.ok) {
      const suffix = res.status === 401 || res.status === 403 ? '（请检查 API Key）' : '';
      return { ok: false, message: `${describeHttpFailure(res, text)}${suffix}` };
    }
    const json = parseJsonSafe(text);
    const version =
      json?.system?.comfyui_version ||
      json?.system?.comfyui_version_str ||
      json?.system?.version ||
      '';
    const device = Array.isArray(json?.devices) && json.devices[0]?.name ? ` · ${json.devices[0].name}` : '';
    let checkpoints = [];
    try {
      checkpoints = await getComfyCheckpoints(config);
    } catch {
      checkpoints = [];
    }
    return {
      ok: true,
      message: `已连接 ComfyUI${version ? ` ${version}` : ''}${device}${
        checkpoints.length ? `，发现 ${checkpoints.length} 个 Checkpoint` : ''
      }`,
      details: {
        baseUrl: base,
        version,
        checkpoints,
        ...(checkpoints[0] ? { firstCheckpoint: checkpoints[0] } : {}),
      },
    };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

function randomRunId() {
  return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

async function uploadComfyInput(config, buffer, filename, mime) {
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  const res = await comfyFetch(
    config,
    '/upload/image',
    { method: 'POST', body: form },
    CONNECT_TIMEOUT_MS + 45_000,
    '上传 ComfyUI 输入图',
  );
  const text = await readResponseText(res);
  if (!res.ok) {
    throw new Error(`上传到 ComfyUI 失败：${describeHttpFailure(res, text)}`);
  }
  const json = parseJsonSafe(text);
  if (!json || typeof json.name !== 'string' || !json.name) {
    throw new Error('上传到 ComfyUI 失败：响应缺少文件名');
  }
  const subfolder = typeof json.subfolder === 'string' ? json.subfolder.trim() : '';
  return { name: json.name, subfolder, type: json.type || 'input' };
}

function uploadedRef(uploaded) {
  return uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
}

/**
 * API 格式工作流中的占位符替换。
 * 整个字符串恰为占位符时保留数字类型；嵌在字符串中时按文本替换。
 */
export function resolveWorkflowTemplate(templateText, values) {
  let template;
  try {
    template = JSON.parse(templateText);
  } catch (e) {
    throw new Error(`ComfyUI 工作流不是有效的 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    throw new Error('ComfyUI 工作流必须是 API 格式的对象（节点 id → 节点）');
  }
  const missing = new Set();
  const tokenRe = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  const replaceString = (s) => {
    const exact = /^\s*\{\{\s*([a-zA-Z0-9_]+)\s*\}\}\s*$/.exec(s);
    if (exact) {
      const key = exact[1];
      if (!(key in values) || values[key] === undefined || values[key] === null) {
        missing.add(key);
        return s;
      }
      return values[key];
    }
    return s.replace(tokenRe, (whole, key) => {
      if (!(key in values) || values[key] === undefined || values[key] === null) {
        missing.add(key);
        return whole;
      }
      return String(values[key]);
    });
  };
  const walk = (node) => {
    if (typeof node === 'string') return replaceString(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  const resolved = walk(template);
  if (missing.size) {
    throw new Error(`ComfyUI 工作流包含无法填充的占位符：${[...missing].join('、')}`);
  }
  return resolved;
}

function sanitizeNumber(value, fallback, min, max, integer = false) {
  let n = Number(value);
  if (!Number.isFinite(n)) n = fallback;
  n = Math.min(max, Math.max(min, n));
  return integer ? Math.round(n) : n;
}

function formatPromptError(json, text, status) {
  const parts = [];
  if (json && typeof json === 'object') {
    const err = json.error;
    if (typeof err === 'string') parts.push(err);
    else if (err && typeof err === 'object') {
      if (err.message) parts.push(String(err.message));
      if (err.type && !String(err.message || '').includes(String(err.type))) parts.push(String(err.type));
    }
    if (json.node_errors && typeof json.node_errors === 'object') {
      for (const [nodeId, nodeErr] of Object.entries(json.node_errors)) {
        const title = nodeErr?.class_type ? `${nodeErr.class_type}（节点 ${nodeId}）` : `节点 ${nodeId}`;
        const errors = Array.isArray(nodeErr?.errors) ? nodeErr.errors : [];
        for (const e of errors) {
          const msg = e?.message || e?.type || '';
          const detail = e?.details ? `：${e.details}` : '';
          if (msg || detail) parts.push(`${title}：${msg}${detail}`);
        }
      }
    }
  }
  if (!parts.length) {
    const raw = (text || '').trim();
    parts.push(raw && !raw.startsWith('<') ? raw.slice(0, 400) : `HTTP ${status}`);
  }
  return `ComfyUI 工作流提交失败：${parts.join('；')}`;
}

function extractStatusError(entry) {
  const messages = entry?.status?.messages;
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (const item of messages) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const [kind, data] = item;
    if (kind === 'execution_error' && data && typeof data === 'object') {
      const node = data.node_type ? `${data.node_type}${data.node_id ? `（节点 ${data.node_id}）` : ''}` : '';
      const msg = data.exception_message || data.message || '';
      if (node || msg) parts.push([node, String(msg).split('\n')[0]].filter(Boolean).join('：'));
    } else if (kind === 'execution_interrupted') {
      parts.push('工作流被中断');
    }
  }
  return parts.join('；');
}

function pickOutputImage(entry) {
  const images = [];
  const outputs = entry?.outputs;
  if (!outputs || typeof outputs !== 'object') return null;
  for (const [nodeId, out] of Object.entries(outputs)) {
    for (const img of Array.isArray(out?.images) ? out.images : []) {
      if (img && typeof img.filename === 'string' && img.filename) {
        images.push({ ...img, nodeId });
      }
    }
  }
  return images.find((x) => x.type === 'output') || images[0] || null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 执行 ComfyUI 工作流。
 * @returns {{ image: string, meta: Record<string, unknown> }}
 */
export async function runComfyWorkflow({
  config,
  image,
  mask,
  workflowTemplate,
  prompt,
  negativePrompt = '',
  checkpoint,
  steps,
  cfg,
  denoise,
  seed,
  targetWidth,
  targetHeight,
  timeoutMs,
}) {
  const base = normalizeBaseUrl(config?.baseUrl);
  if (!config || !base) throw new Error('未配置 ComfyUI 地址');
  if (!workflowTemplate || !String(workflowTemplate).trim()) throw new Error('缺少 ComfyUI 工作流');
  if (!prompt || !String(prompt).trim()) throw new Error('提示词不能为空');

  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + budget;
  const started = Date.now();

  const { buffer: inputBuffer } = parseImageDataUrl(image, '输入图片');
  const inputInfo = await inspectImage(inputBuffer, '输入图片');
  const width = inputInfo.width;
  const height = inputInfo.height;

  // 只有引用 checkpoint 的工作流才需要解析 /object_info；Qwen-Image 2.1 等工作流使用 UNETLoader，不需要 checkpoint。
  const workflowText = String(workflowTemplate);
  // 只有使用 {{checkpoint}} 占位符时才需要解析/选择 Checkpoint；工作流里写死 ckpt_name 的插件
  // （例如 SD 1.5 Inpainting 固定 sd-v1-5-inpainting.ckpt）不应触发 /object_info，也不应受连接默认值影响。
  const needsCheckpoint = workflowText.includes('{{checkpoint}}');
  let ckpt = '';
  if (needsCheckpoint) {
    ckpt = typeof checkpoint === 'string' ? checkpoint.trim() : '';
    if (!ckpt && typeof config.defaultCheckpoint === 'string') {
      ckpt = config.defaultCheckpoint.trim();
    }
    if (!ckpt) {
      const list = await getComfyCheckpoints(config);
      if (list.length) ckpt = list[0];
    }
    if (!ckpt) {
      throw new Error('未找到可用的 Checkpoint：请先在 ComfyUI 安装模型，或在设置/高级选项里填写 Checkpoint 名称');
    }
  }

  const runId = randomRunId();
  const imagePng = await imageToPng(image, '输入图片');
  const uploadedImage = await uploadComfyInput(
    config,
    imagePng,
    `moguya-${runId}-image.png`,
    'image/png',
  );
  let uploadedMask = null;
  if (mask) {
    const maskPng = await buildComfyMaskPng(mask, width, height);
    uploadedMask = await uploadComfyInput(
      config,
      maskPng,
      `moguya-${runId}-mask.png`,
      'image/png',
    );
  } else if (String(workflowTemplate).includes('{{mask_name}}')) {
    throw new Error('ComfyUI 去水印需要先涂抹水印区域');
  }

  const safeSeed =
    seed === undefined || seed === null || !Number.isFinite(Number(seed))
      ? Math.floor(Math.random() * 2 ** 32)
      : Math.max(0, Math.min(2 ** 32 - 1, Math.round(Number(seed))));
  const values = {
    image_name: uploadedRef(uploadedImage),
    mask_name: uploadedMask ? uploadedRef(uploadedMask) : '',
    prompt: String(prompt).trim(),
    negative_prompt: String(negativePrompt || ''),
    checkpoint: ckpt,
    seed: safeSeed,
    steps: sanitizeNumber(steps, 24, 1, 200, true),
    cfg: sanitizeNumber(cfg, 7, 0, 50),
    denoise: sanitizeNumber(denoise, 1, 0.01, 1),
    filename_prefix: 'moguya_watermark',
    width:
      Number.isFinite(Number(targetWidth)) && Number(targetWidth) > 0
        ? Math.max(1, Math.min(16384, Math.round(Number(targetWidth))))
        : width,
    height:
      Number.isFinite(Number(targetHeight)) && Number(targetHeight) > 0
        ? Math.max(1, Math.min(16384, Math.round(Number(targetHeight))))
        : height,
  };
  const workflow = resolveWorkflowTemplate(String(workflowTemplate), values);

  const promptRes = await comfyFetch(
    config,
    '/prompt',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: `moguya-${randomUUID()}` }),
    },
    90_000,
    '提交 ComfyUI 工作流',
  );
  const promptText = await readResponseText(promptRes);
  const promptJson = parseJsonSafe(promptText);
  if (!promptRes.ok) {
    throw new Error(formatPromptError(promptJson, promptText, promptRes.status));
  }
  if (promptJson?.node_errors && Object.keys(promptJson.node_errors).length) {
    throw new Error(formatPromptError(promptJson, promptText, promptRes.status));
  }
  const promptId =
    typeof promptJson?.prompt_id === 'string'
      ? promptJson.prompt_id
      : typeof promptJson?.promptId === 'string'
        ? promptJson.promptId
        : '';
  if (!promptId) {
    throw new Error(formatPromptError(promptJson, promptText, promptRes.status));
  }

  let output = null;
  let lastStatus = '';
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(
        `ComfyUI 工作流执行超时（${Math.round(budget / 1000)} 秒）${
          lastStatus ? `，最后状态：${lastStatus}` : ''
        }`,
      );
    }
    const remain = Math.max(1_000, deadline - Date.now());
    const histRes = await comfyFetch(
      config,
      `/history/${encodeURIComponent(promptId)}`,
      { method: 'GET' },
      Math.min(30_000, remain + 2_000),
      '查询 ComfyUI 历史',
    );
    const histText = await readResponseText(histRes);
    if (!histRes.ok) {
      throw new Error(`查询 ComfyUI 工作流状态失败：${describeHttpFailure(histRes, histText)}`);
    }
    const histJson = parseJsonSafe(histText);
    const entry = histJson && typeof histJson === 'object' ? histJson[promptId] : null;
    if (entry) {
      const statusStr = String(entry?.status?.status_str || '');
      if (statusStr) lastStatus = statusStr;
      const statusError = extractStatusError(entry);
      if (statusStr === 'error' || statusError) {
        throw new Error(`ComfyUI 工作流执行失败${statusError ? `：${statusError}` : ''}`);
      }
      const picked = pickOutputImage(entry);
      if (picked) {
        output = picked;
        break;
      }
      if (entry?.status?.completed === true || statusStr === 'success') {
        throw new Error('ComfyUI 工作流已完成，但输出中没有图片（请确认工作流包含 SaveImage 节点）');
      }
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(50, deadline - Date.now())));
  }

  const viewParams = new URLSearchParams();
  viewParams.set('filename', output.filename);
  if (output.subfolder) viewParams.set('subfolder', output.subfolder);
  if (output.type) viewParams.set('type', output.type);
  const viewRes = await comfyFetch(
    config,
    `/view?${viewParams.toString()}`,
    { method: 'GET' },
    90_000,
    '下载 ComfyUI 输出图',
  );
  if (!viewRes.ok) {
    const t = await readResponseText(viewRes);
    throw new Error(`下载 ComfyUI 输出图失败：${describeHttpFailure(viewRes, t)}`);
  }
  const ct = (viewRes.headers.get('content-type') || '').toLowerCase();
  const buf = Buffer.from(await viewRes.arrayBuffer());
  let info;
  try {
    info = await inspectImage(buf, 'ComfyUI 输出图');
  } catch {
    throw new Error('ComfyUI 返回的输出不是有效图片，请检查工作流输出节点');
  }
  const mime = ct.startsWith('image/') ? ct.split(';')[0].trim() : mimeForFormat(info.format);
  return {
    image: bufferToDataUrl(buf, mime),
    meta: {
      promptId,
      checkpoint: ckpt,
      output: {
        filename: output.filename,
        subfolder: output.subfolder || '',
        type: output.type || 'output',
      },
      durationMs: Date.now() - started,
    },
  };
}
