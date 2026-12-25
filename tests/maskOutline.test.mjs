/**
 * maskOutline 宿主遮罩预处理测试（P-Q-Image-2.1-Remove-Object 官方几何，等价于 draw_outline.py）：
 *   - 遮罩内部与 gap（2px）内保持原图；ring（距离 gap < d <= gap+width）为纯红并 alpha=255
 *   - 空遮罩 drawn=false 且返回原 data URL
 *   - 短边 > largeShortSide（900）时使用 widthLarge（4），否则 width（3）
 *   - 自定义 gap/width/color 生效
 * 几何参数直接取真实插件 manifest.maskOutline，避免测试与契约漂移。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { applyMaskOutlineToImage } from '../server/imageOps.mjs';
import {
  REAL_PLUGIN_DIR,
  decodeDataUrl,
  makeImageBuffer,
  readRgba,
  toDataUrl,
} from './helpers/mockServers.mjs';

const OUTLINE = JSON.parse(
  await fs.readFile(path.join(REAL_PLUGIN_DIR, 'plugin.json'), 'utf8'),
).maskOutline;
const ORIGINAL = { r: 51, g: 102, b: 170 };
const IMAGE_COLOR = '#3366aa';
const RED = [255, 0, 0, 255];

/** 生成黑底白色矩形遮罩（坐标含 x0/x1、y0/y1）。 */
async function makeSquareMaskBuffer({ width, height, x0, y0, x1, y1 }) {
  const gray = Buffer.alloc(width * height, 0);
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) gray[y * width + x] = 255;
  }
  return sharp(gray, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

function pixel(rgba, x, y) {
  const p = (y * rgba.width + x) * 4;
  return [rgba.data[p], rgba.data[p + 1], rgba.data[p + 2], rgba.data[p + 3]];
}

function assertOriginal(rgba, x, y, label) {
  assert.deepEqual(
    pixel(rgba, x, y),
    [ORIGINAL.r, ORIGINAL.g, ORIGINAL.b, 255],
    `${label || `(${x},${y})`} 应保持原图颜色`,
  );
}

function assertRed(rgba, x, y) {
  assert.deepEqual(pixel(rgba, x, y), RED, `(${x},${y}) 应为纯红轮廓`);
}

test('applyMaskOutlineToImage 官方几何：mask 内部与 2px gap 内不红，距离 3..5 纯红，距离 6 恢复原图', async () => {
  assert.equal(OUTLINE.gap, 2);
  assert.equal(OUTLINE.width, 3);
  assert.equal(OUTLINE.widthLarge, 4);
  assert.equal(OUTLINE.largeShortSide, 900);
  assert.deepEqual(OUTLINE.color, [255, 0, 0]);

  const width = 24;
  const height = 24;
  const imageDataUrl = toDataUrl(await makeImageBuffer({ width, height, color: IMAGE_COLOR }));
  // 24x24 图，中心 8x8 白色方块遮罩（x/y = 8..15）。
  const maskDataUrl = toDataUrl(
    await makeSquareMaskBuffer({ width, height, x0: 8, y0: 8, x1: 15, y1: 15 }),
  );

  const result = await applyMaskOutlineToImage({ imageDataUrl, maskDataUrl, outline: OUTLINE });
  assert.equal(result.drawn, true);
  assert.equal(result.width, 24);
  assert.equal(result.height, 24);
  assert.match(result.image, /^data:image\/png;base64,/);
  assert.notEqual(result.image, imageDataUrl);

  const rgba = await readRgba(decodeDataUrl(result.image).buffer);
  assert.equal(rgba.width, 24);
  assert.equal(rgba.height, 24);
  assert.equal(rgba.channels, 4);

  // 遮罩内部保持原图（不会整块涂红）
  for (const [x, y] of [
    [8, 8],
    [10, 10],
    [15, 15],
    [12, 12],
  ]) {
    assertOriginal(rgba, x, y, `遮罩内部 (${x},${y})`);
  }

  // gap 内（距离 1 或 2）保持原图：左/右/上/下四边
  for (const [x, y] of [
    [7, 12],
    [6, 12],
    [16, 12],
    [17, 12],
    [12, 7],
    [12, 6],
    [12, 16],
    [12, 17],
  ]) {
    assertOriginal(rgba, x, y, `gap 内 (${x},${y})`);
  }

  // ring 上（距离 3、4、5）为纯红、完全不透明：四边各 3px
  for (const [x, y] of [
    [5, 12],
    [4, 12],
    [3, 12],
    [18, 12],
    [19, 12],
    [20, 12],
    [12, 5],
    [12, 4],
    [12, 3],
    [12, 18],
    [12, 19],
    [12, 20],
  ]) {
    assertRed(rgba, x, y);
  }

  // ring 外（距离 6）恢复原图
  for (const [x, y] of [
    [2, 12],
    [21, 12],
    [12, 2],
    [12, 21],
    [0, 0],
    [23, 23],
  ]) {
    assertOriginal(rgba, x, y, `ring 外 (${x},${y})`);
  }
});

test('applyMaskOutlineToImage 空遮罩：drawn=false 且原样返回 data URL；全黑/无白色像素不绘制', async () => {
  const imageDataUrl = toDataUrl(await makeImageBuffer({ width: 24, height: 24, color: IMAGE_COLOR }));
  const emptyMask = Buffer.alloc(24 * 24, 0);
  const emptyMaskDataUrl = toDataUrl(
    await sharp(emptyMask, { raw: { width: 24, height: 24, channels: 1 } }).png().toBuffer(),
  );

  const result = await applyMaskOutlineToImage({
    imageDataUrl,
    maskDataUrl: emptyMaskDataUrl,
    outline: OUTLINE,
  });
  assert.equal(result.drawn, false);
  assert.equal(result.image, imageDataUrl, '空遮罩应原样返回输入 data URL');
  assert.equal(result.width, 24);
  assert.equal(result.height, 24);

  // 只有低于阈值（<=127）的灰像素也不应绘制
  const grayMask = Buffer.alloc(24 * 24, 100);
  const grayMaskDataUrl = toDataUrl(
    await sharp(grayMask, { raw: { width: 24, height: 24, channels: 1 } }).png().toBuffer(),
  );
  const grayResult = await applyMaskOutlineToImage({
    imageDataUrl,
    maskDataUrl: grayMaskDataUrl,
    outline: OUTLINE,
  });
  assert.equal(grayResult.drawn, false);
  assert.equal(grayResult.image, imageDataUrl);
});

test('applyMaskOutlineToImage 大图（短边 901 > 900）使用 widthLarge=4：距离 6 也是纯红，距离 7 恢复原图', async () => {
  const width = 901;
  const height = 901;
  const imageDataUrl = toDataUrl(await makeImageBuffer({ width, height, color: IMAGE_COLOR }));
  // 中心 5x5 白色方块（x/y = 448..452）
  const maskDataUrl = toDataUrl(
    await makeSquareMaskBuffer({ width, height, x0: 448, y0: 448, x1: 452, y1: 452 }),
  );

  const result = await applyMaskOutlineToImage({ imageDataUrl, maskDataUrl, outline: OUTLINE });
  assert.equal(result.drawn, true);
  assert.equal(result.width, 901);
  assert.equal(result.height, 901);
  const rgba = await readRgba(decodeDataUrl(result.image).buffer);

  // 短边 901：outer = gap(2) + widthLarge(4) = 6
  // 右侧：mask 到 452；453/454 为 gap；455、456、457、458 为 ring；459 为外部。
  assertOriginal(rgba, 454, 450, 'gap 内 d=2');
  for (const x of [455, 456, 457, 458]) assertRed(rgba, x, 450);
  assertOriginal(rgba, 459, 450, 'd=7 ring 外');
  // 左侧对称
  assertOriginal(rgba, 446, 450, 'gap 内 d=2');
  for (const x of [445, 444, 443, 442]) assertRed(rgba, x, 450);
  assertOriginal(rgba, 441, 450, 'd=7 ring 外');
  // 遮罩内部与远离区域保持原图
  assertOriginal(rgba, 450, 450, '遮罩内部');
  assertOriginal(rgba, 400, 450, '远离遮罩');
});

test('applyMaskOutlineToImage 支持自定义 gap/width/color（gap=0 width=1 绿色）', async () => {
  const width = 16;
  const height = 16;
  const imageDataUrl = toDataUrl(await makeImageBuffer({ width, height, color: IMAGE_COLOR }));
  const maskDataUrl = toDataUrl(
    await makeSquareMaskBuffer({ width, height, x0: 4, y0: 4, x1: 11, y1: 11 }),
  );
  const result = await applyMaskOutlineToImage({
    imageDataUrl,
    maskDataUrl,
    outline: { gap: 0, width: 1, widthLarge: 2, largeShortSide: 900, color: [0, 255, 0] },
  });
  assert.equal(result.drawn, true);
  const rgba = await readRgba(decodeDataUrl(result.image).buffer);
  assert.deepEqual(pixel(rgba, 3, 8), [0, 255, 0, 255], '紧邻遮罩的一圈应为自定义绿色');
  assert.deepEqual(pixel(rgba, 12, 8), [0, 255, 0, 255]);
  assert.deepEqual(pixel(rgba, 8, 3), [0, 255, 0, 255]);
  assert.deepEqual(pixel(rgba, 8, 12), [0, 255, 0, 255]);
  // gap=0：距离 2 不绘制；遮罩内部保持原图
  assertOriginal(rgba, 2, 8, '距遮罩 2px');
  assertOriginal(rgba, 8, 8, '遮罩内部');
});
