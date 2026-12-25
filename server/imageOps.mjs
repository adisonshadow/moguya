/**
 * 图像数据与遮罩的纯工具函数（服务端使用 sharp）。
 * 所有图像插件的输出都会经过这里校验并统一转为 PNG，保证可安全写回编辑器。
 */
import sharp from 'sharp';

const DATA_URL_RE = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i;

export function parseImageDataUrl(dataUrl, label = '图片') {
  if (typeof dataUrl !== 'string') {
    throw new Error(`${label}必须是 data URL`);
  }
  const trimmed = dataUrl.trim();
  const m = DATA_URL_RE.exec(trimmed);
  if (!m) throw new Error(`${label}不是有效的 base64 data URL`);
  const mime = m[1].toLowerCase();
  const base64 = m[2].replace(/\s+/g, '');
  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    throw new Error(`${label} base64 解码失败`);
  }
  if (!buffer.length) throw new Error(`${label}内容为空`);
  return { mime, buffer, dataUrl: trimmed };
}

export function bufferToDataUrl(buffer, mime = 'image/png') {
  return `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
}

export function mimeForFormat(format) {
  switch (String(format || '').toLowerCase()) {
    case 'jpeg':
    case 'jpg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'tiff':
    case 'tif':
      return 'image/tiff';
    case 'svg':
      return 'image/svg+xml';
    default:
      return 'image/png';
  }
}

/** 读取图像尺寸；非图片会抛出可读错误。 */
export async function inspectImage(buffer, label = '图片') {
  try {
    const meta = await sharp(buffer).metadata();
    if (!meta.width || !meta.height) throw new Error('无法读取图像尺寸');
    return {
      width: meta.width,
      height: meta.height,
      format: meta.format || 'png',
      hasAlpha: !!meta.hasAlpha,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`${label}无法解码为图片：${msg}`);
  }
}

/** 转为无透明通道黑底灰度 PNG（白 = 需要修复），供 ComfyUI LoadImageMask 使用。 */
export async function buildComfyMaskPng(maskDataUrl, width, height) {
  const { buffer } = parseImageDataUrl(maskDataUrl, '遮罩');
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('遮罩缺少目标尺寸');
  }
  return sharp(buffer)
    .resize(Math.round(width), Math.round(height), { fit: 'fill' })
    .flatten({ background: '#000000' })
    .greyscale()
    .toColourspace('srgb')
    .png()
    .toBuffer();
}

/**
 * OpenAI Images Edits 的 mask 约定：与 image 同尺寸的 PNG，alpha=0 的区域允许重绘。
 * 输入遮罩为黑底白笔触，这里把白色笔触转成透明，其余区域保留不透明。
 */
export async function buildOpenAiMaskPng(imageDataUrl, maskDataUrl) {
  const { buffer: imageBuffer } = parseImageDataUrl(imageDataUrl, '图片');
  const { buffer: maskBuffer } = parseImageDataUrl(maskDataUrl, '遮罩');
  const { data: rawImage, info } = await sharp(imageBuffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  if (channels !== 4) throw new Error('无法准备图像 alpha 通道');

  let maskGray;
  try {
    maskGray = await sharp(maskBuffer)
      .resize(width, height, { fit: 'fill' })
      .flatten({ background: '#000000' })
      .greyscale()
      .raw()
      .toBuffer();
  } catch (e) {
    throw new Error(`遮罩无法解码：${e instanceof Error ? e.message : String(e)}`);
  }
  if (maskGray.length !== width * height) {
    throw new Error('遮罩尺寸与图片不一致');
  }

  const rgba = Buffer.from(rawImage);
  for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
    // 白色（需要去除）→ alpha 0（可编辑）；黑色（保留）→ 不透明。
    rgba[p + 3] = 255 - maskGray[i];
  }
  return sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

/** 把任意图片 data URL 转为 PNG buffer（用于上传给需要 PNG 的接口）。 */
export async function imageToPng(imageDataUrl, label = '图片') {
  const { buffer } = parseImageDataUrl(imageDataUrl, label);
  try {
    return await sharp(buffer).png().toBuffer();
  } catch (e) {
    throw new Error(`${label}无法解码为图片：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 把黑底白笔触遮罩转换为图片上的纯红轮廓（P-Q-Image-2.1-Remove-Object 的官方几何约定）：
 * 以遮罩像素为中心，在距离 (gap, gap+width] 的像素上绘制红色；短边超过 largeShortSide 时用 widthLarge。
 * 这是官方 ComfyUI 自定义节点 PreciseRemovalOutline / draw_outline.py 的等价实现，
 * 让插件无需安装 custom_nodes 即可使用官方 6 步工作流。
 *
 * @returns {{ image: string, drawn: boolean, width: number, height: number }}
 */
export async function applyMaskOutlineToImage({ imageDataUrl, maskDataUrl, outline = {} }) {
  const { buffer: imageBuffer } = parseImageDataUrl(imageDataUrl, '图片');
  const { buffer: maskBuffer } = parseImageDataUrl(maskDataUrl, '遮罩');

  let rawImage;
  let info;
  try {
    ({ data: rawImage, info } = await sharp(imageBuffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true }));
  } catch (e) {
    throw new Error(`图片无法解码：${e instanceof Error ? e.message : String(e)}`);
  }
  const { width, height, channels } = info;
  if (channels !== 4) throw new Error('无法准备图像 alpha 通道');
  if (!width || !height) throw new Error('图片尺寸无效');

  let maskGray;
  try {
    maskGray = await sharp(maskBuffer)
      .resize(width, height, { fit: 'fill' })
      .flatten({ background: '#000000' })
      .greyscale()
      .raw()
      .toBuffer();
  } catch (e) {
    throw new Error(`遮罩无法解码：${e instanceof Error ? e.message : String(e)}`);
  }
  if (maskGray.length !== width * height) throw new Error('遮罩尺寸与图片不一致');

  const gap = Math.max(0, Math.round(Number.isFinite(Number(outline.gap)) ? Number(outline.gap) : 2));
  const largeShortSide = Number.isFinite(Number(outline.largeShortSide))
    ? Number(outline.largeShortSide)
    : 900;
  const shortSide = Math.min(width, height);
  const baseWidth = Math.max(1, Math.round(Number.isFinite(Number(outline.width)) ? Number(outline.width) : 3));
  const largeWidth = Math.max(
    1,
    Math.round(Number.isFinite(Number(outline.widthLarge)) ? Number(outline.widthLarge) : 4),
  );
  const ringWidth = shortSide > largeShortSide ? largeWidth : baseWidth;
  const outer = gap + ringWidth;

  const offsets = [];
  for (let dy = -outer; dy <= outer; dy += 1) {
    for (let dx = -outer; dx <= outer; dx += 1) {
      const distance = Math.hypot(dx, dy);
      if (distance <= outer + 1e-6) offsets.push([dx, dy, distance <= gap + 1e-6]);
    }
  }

  const outerBand = new Uint8Array(width * height);
  const innerBand = new Uint8Array(width * height);
  let hasMask = false;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (maskGray[row + x] > 127) {
        hasMask = true;
        for (let k = 0; k < offsets.length; k += 1) {
          const offset = offsets[k];
          const nx = x + offset[0];
          const ny = y + offset[1];
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          outerBand[ny * width + nx] = 1;
          if (offset[2]) innerBand[ny * width + nx] = 1;
        }
      }
    }
  }
  if (!hasMask) {
    return { image: imageDataUrl, drawn: false, width, height };
  }

  const rawColor = Array.isArray(outline.color) && outline.color.length >= 3 ? outline.color : [255, 0, 0];
  const red = Math.max(0, Math.min(255, Math.round(Number(rawColor[0]) || 0)));
  const green = Math.max(0, Math.min(255, Math.round(Number(rawColor[1]) || 0)));
  const blue = Math.max(0, Math.min(255, Math.round(Number(rawColor[2]) || 0)));

  const rgba = Buffer.from(rawImage);
  for (let i = 0; i < width * height; i += 1) {
    // 官方 draw_outline.outline_ring：距离遮罩 (gap, gap+width] 的像素；遮罩内部及 gap 内保持原样。
    if (!outerBand[i] || innerBand[i]) continue;
    const p = i * 4;
    rgba[p] = red;
    rgba[p + 1] = green;
    rgba[p + 2] = blue;
    rgba[p + 3] = 255;
  }

  let png;
  try {
    png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
  } catch (e) {
    throw new Error(`绘制红色轮廓失败：${e instanceof Error ? e.message : String(e)}`);
  }
  return { image: bufferToDataUrl(png, 'image/png'), drawn: true, width, height };
}

/**
 * 校验插件返回的结果，并统一转为 PNG。
 * preserveSize 为 true 时缩回输入图尺寸，避免替换图层后版式变化。
 */
export async function finalizePluginResult({
  image,
  originalBuffer,
  originalSize,
  preserveSize = true,
}) {
  const { buffer } = parseImageDataUrl(image, '插件返回结果');
  const resultInfo = await inspectImage(buffer, '插件返回结果');

  let pipeline = sharp(buffer);
  let width = resultInfo.width;
  let height = resultInfo.height;
  if (preserveSize && originalSize?.width > 0 && originalSize?.height > 0) {
    width = originalSize.width;
    height = originalSize.height;
    if (resultInfo.width !== width || resultInfo.height !== height) {
      pipeline = pipeline.resize(width, height, { fit: 'fill' });
    }
  }
  let pngBuffer;
  try {
    pngBuffer = await pipeline.png().toBuffer();
  } catch (e) {
    throw new Error(`处理插件结果失败：${e instanceof Error ? e.message : String(e)}`);
  }
  // 读取最终尺寸（保留 EXIF 方向等可能影响尺寸的输入时也以实际输出为准）
  const outMeta = await inspectImage(pngBuffer, '插件结果');
  void originalBuffer;
  return {
    image: bufferToDataUrl(pngBuffer, 'image/png'),
    width: outMeta.width,
    height: outMeta.height,
  };
}
