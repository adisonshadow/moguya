/**
 * ComfyUI 安装目录检查（server/comfyuiInstallDir.mjs）单元测试：
 *   - 空值 / 相对路径 / 不存在目录 / 文件路径 → 结构化结果 + 可读 reason（ok 始终为 true，不抛异常）
 *   - 判定标准：目录内同时存在 models/ 与 main.py / nodes.py / comfy 三者之一
 *   - 只有 models/ 或只有 main.py 不算 ComfyUI；普通目录 invalid；markers 如实反映标志
 *   - 带引号/前后空格的绝对路径可识别；检查过程只读：不创建缺失目录、不改目录条目 / 内容 / mtime
 * 不启动任何服务、不访问网络；Electron IPC 仅静态核对（见 README）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkComfyuiInstallDir } from '../server/comfyuiInstallDir.mjs';
import { makeTempDir, cleanupTempDir } from './helpers/mockServers.mjs';

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function listTree(dir, prefix = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(`${rel}/`);
      out.push(...(await listTree(full, rel)));
    } else {
      const content = await fs.readFile(full, 'utf8');
      out.push(`${rel}:${content}`);
    }
  }
  return out.sort();
}

function expectedMarkers({ mainPy = false, nodesPy = false, comfyDir = false, modelsDir = false, customNodesDir = false, userDir = false } = {}) {
  return { mainPy, nodesPy, comfyDir, modelsDir, customNodesDir, userDir };
}

test('checkComfyuiInstallDir：空值/相对路径/不存在目录/文件路径返回可读结构与 reason，且不创建目录', async () => {
  const tmp = await makeTempDir('moguya-install-dir-unit-');
  try {
    // 空值：未填写安装目录；ok=true，其余为默认空结构
    for (const input of ['', '   ', null, undefined]) {
      const res = await checkComfyuiInstallDir(input);
      assert.deepEqual(res, {
        ok: true,
        installDir: '',
        exists: false,
        isDirectory: false,
        isComfyUi: false,
        markers: {},
        reason: '未填写安装目录',
      });
    }

    // 相对路径：不是绝对路径，不查磁盘（即使同名目录存在也不误判）
    for (const input of ['ComfyUI', './models', '..\\ComfyUI', 'C:relative']) {
      const res = await checkComfyuiInstallDir(input);
      assert.equal(res.ok, true, `${input}: ok`);
      assert.equal(res.installDir, input.trim());
      assert.equal(res.exists, false, `${input}: 相对路径不应探测磁盘`);
      assert.equal(res.isDirectory, false);
      assert.equal(res.isComfyUi, false);
      assert.deepEqual(res.markers, {});
      assert.match(res.reason, /需填写绝对路径/);
    }

    // 不存在的绝对路径：exists=false、isComfyUi=false、可读提示；绝不创建目录（连父目录也不创建）
    const missing = path.join(tmp, 'not-created', 'ComfyUI');
    const missingRes = await checkComfyuiInstallDir(missing);
    assert.deepEqual(missingRes, {
      ok: true,
      installDir: path.resolve(missing),
      exists: false,
      isDirectory: false,
      isComfyUi: false,
      markers: {},
      reason: '目录不存在（安装时不会自动创建 ComfyUI 本体）',
    });
    assert.equal(await pathExists(missing), false, '检查不应创建 ComfyUI 目录');
    assert.equal(await pathExists(path.dirname(missing)), false, '检查不应创建父目录');

    // 文件路径：exists=true、isDirectory=false、isComfyUi=false，可读原因
    const filePath = path.join(tmp, 'plain-file.txt');
    await fs.writeFile(filePath, 'not a directory', 'utf8');
    const fileRes = await checkComfyuiInstallDir(filePath);
    assert.equal(fileRes.ok, true);
    assert.equal(fileRes.installDir, path.resolve(filePath));
    assert.equal(fileRes.exists, true);
    assert.equal(fileRes.isDirectory, false);
    assert.equal(fileRes.isComfyUi, false);
    assert.deepEqual(fileRes.markers, {});
    assert.equal(fileRes.reason, '该路径不是文件夹，请填写 ComfyUI 安装目录');

    // 检查只是读：tmp 里只多了我们主动创建的 plain-file.txt
    assert.deepEqual(await fs.readdir(tmp), ['plain-file.txt']);
  } finally {
    await cleanupTempDir(tmp);
  }
});

test('checkComfyuiInstallDir：models + main.py / nodes.py / comfy 任一成立即 ComfyUI；只有 models 或只有 main.py 不成立', async () => {
  const tmp = await makeTempDir('moguya-install-dir-markers-');
  try {
    const cases = [
      {
        name: 'empty-dir',
        dirs: [],
        files: [],
        isComfyUi: false,
        markers: expectedMarkers(),
      },
      {
        name: 'main-only',
        dirs: [],
        files: ['main.py'],
        isComfyUi: false,
        markers: expectedMarkers({ mainPy: true }),
      },
      {
        name: 'models-only',
        dirs: ['models'],
        files: [],
        isComfyUi: false,
        markers: expectedMarkers({ modelsDir: true }),
      },
      {
        name: 'nodes-only',
        dirs: [],
        files: ['nodes.py'],
        isComfyUi: false,
        markers: expectedMarkers({ nodesPy: true }),
      },
      {
        name: 'models-main',
        dirs: ['models'],
        files: ['main.py'],
        isComfyUi: true,
        markers: expectedMarkers({ modelsDir: true, mainPy: true }),
      },
      {
        name: 'models-nodes',
        dirs: ['models'],
        files: ['nodes.py'],
        isComfyUi: true,
        markers: expectedMarkers({ modelsDir: true, nodesPy: true }),
      },
      {
        name: 'models-comfy',
        dirs: ['models', 'comfy'],
        files: [],
        isComfyUi: true,
        markers: expectedMarkers({ modelsDir: true, comfyDir: true }),
      },
      {
        name: 'models-all-markers',
        dirs: ['models', 'comfy', 'custom_nodes', 'user'],
        files: ['main.py', 'nodes.py'],
        isComfyUi: true,
        markers: expectedMarkers({
          mainPy: true,
          nodesPy: true,
          comfyDir: true,
          modelsDir: true,
          customNodesDir: true,
          userDir: true,
        }),
      },
    ];

    for (const item of cases) {
      const dir = path.join(tmp, item.name);
      await fs.mkdir(dir, { recursive: true });
      // comfy/ 在真实安装中是目录（标志只看条目名，但按真实布局创建目录）
      for (const sub of item.dirs) await fs.mkdir(path.join(dir, sub), { recursive: true });
      for (const file of item.files) {
        await fs.writeFile(path.join(dir, file), `# ${file}\nprint("mock")\n`, 'utf8');
      }
      const res = await checkComfyuiInstallDir(dir);
      assert.equal(res.ok, true, `${item.name}: ok`);
      assert.equal(res.installDir, path.resolve(dir), `${item.name}: installDir`);
      assert.equal(res.exists, true, `${item.name}: exists`);
      assert.equal(res.isDirectory, true, `${item.name}: isDirectory`);
      assert.equal(res.isComfyUi, item.isComfyUi, `${item.name}: isComfyUi`);
      assert.deepEqual(res.markers, item.markers, `${item.name}: markers`);
      if (item.isComfyUi) {
        assert.equal(res.reason, '', `${item.name}: 合法 ComfyUI 目录 reason 应为空`);
      } else {
        assert.match(
          res.reason,
          /未在该目录中发现 ComfyUI 标志（需要 models\/ 以及 main\.py \/ nodes\.py \/ comfy\/ 之一）/,
          `${item.name}: 应给出可读原因`,
        );
      }
    }
  } finally {
    await cleanupTempDir(tmp);
  }
});

test('checkComfyuiInstallDir：带引号/空格的绝对路径可识别；只读检查不改目录条目/内容/mtime，也不创建缺失目录', async () => {
  const tmp = await makeTempDir('moguya-install-dir-quoted-');
  try {
    const dir = path.join(tmp, 'Comfy UI 中文目录');
    await fs.mkdir(path.join(dir, 'models'), { recursive: true });
    await fs.mkdir(path.join(dir, 'comfy'), { recursive: true });
    await fs.mkdir(path.join(dir, 'custom_nodes'), { recursive: true });
    await fs.mkdir(path.join(dir, 'user'), { recursive: true });
    await fs.writeFile(path.join(dir, 'main.py'), 'print("comfy")\n', 'utf8');
    await fs.writeFile(path.join(dir, 'nodes.py'), '# nodes\n', 'utf8');
    await fs.writeFile(path.join(dir, 'models', 'keep.txt'), 'keep me\n', 'utf8');

    const treeBefore = await listTree(dir);
    const dirStatBefore = await fs.stat(dir);
    const modelsDirStatBefore = await fs.stat(path.join(dir, 'models'));
    const tmpEntriesBefore = (await fs.readdir(tmp)).sort();

    const expected = {
      ok: true,
      installDir: path.resolve(dir),
      exists: true,
      isDirectory: true,
      isComfyUi: true,
      markers: expectedMarkers({
        mainPy: true,
        nodesPy: true,
        comfyDir: true,
        modelsDir: true,
        customNodesDir: true,
        userDir: true,
      }),
      reason: '',
    };

    // 双引号 + 前后空白（Windows 资源管理器「复制路径」常见）与单引号 + 前后空白都能识别
    for (const input of [`  "${dir}"  `, ` '${dir}' `, `\t${dir}\n`]) {
      const res = await checkComfyuiInstallDir(input);
      assert.deepEqual(res, expected, `路径输入应被识别：${JSON.stringify(input)}`);
    }

    // 只读：目录树、文件内容、目录与 models/ 的 mtime、tmp 顶层条目均不变
    assert.deepEqual(await listTree(dir), treeBefore);
    assert.equal((await fs.stat(dir)).mtimeMs, dirStatBefore.mtimeMs, '不应修改目录 mtime');
    assert.equal(
      (await fs.stat(path.join(dir, 'models'))).mtimeMs,
      modelsDirStatBefore.mtimeMs,
      '不应修改 models/ mtime',
    );
    assert.deepEqual((await fs.readdir(tmp)).sort(), tmpEntriesBefore);

    // 带引号的不存在路径也不应被创建
    const missing = path.join(tmp, 'quoted-missing', 'ComfyUI');
    const missingRes = await checkComfyuiInstallDir(`"${missing}"`);
    assert.equal(missingRes.installDir, path.resolve(missing));
    assert.equal(missingRes.exists, false);
    assert.equal(missingRes.isComfyUi, false);
    assert.match(missingRes.reason, /目录不存在/);
    assert.equal(await pathExists(missing), false);
    assert.equal(await pathExists(path.dirname(missing)), false);
  } finally {
    await cleanupTempDir(tmp);
  }
});
