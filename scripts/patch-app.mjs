#!/usr/bin/env node
/**
 * patch:app —— 把 vite build 的产物直接写回已安装的 .app，跳过 electron-builder + dmg。
 *
 * 背景：完整 `pnpm build` 里最慢的是打包 asar（2GB）+ 压缩 dmg（十几分钟）。
 * 改一行渲染/主进程代码时没必要走全程，这个脚本只做必要的事：
 *
 *   1. vite build（约 10~20 秒）
 *   2. 把 dist/ 与 dist-electron/ 的最新内容写进 app.asar
 *   3. 重算 asar header 的 offset / integrity
 *   4. 同步 Info.plist 里的 ElectronAsarIntegrity 哈希（否则 Electron 拒绝加载）
 *   5. 清理 app.asar.unpacked 里不再需要的旧副本
 *
 * 用法：
 *   pnpm patch:app                  # 构建 + 写回 /Applications/蘑菇鸭.app
 *   pnpm patch:app --no-build       # 直接用现有 dist/dist-electron
 *   pnpm patch:app --app /path/x.app
 *
 * 注意：不处理 node_modules、electron/models、图标、版本号；这些变了请走完整 build。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLOCK_SIZE = 4 * 1024 * 1024;
const SYNC_PREFIXES = ['dist/', 'dist-electron/'];
// dist / dist-electron 内的文件是否要 asarUnpack。目前全走 asar。
// 注意：plugins/ 通过 extraResources 安装到 resources/plugins，不由本脚本同步；
// 插件有变化时请走完整 `pnpm build`。
const UNPACKED_PREFIXES = [];
const DEFAULT_APP = '/Applications/蘑菇鸭.app';

// ---------- asar 读写（格式与 @electron/asar 保持一致） ----------

// 布局：[u32 payloadSize=4][u32 headerBytes]  |  [u32 payloadSize][u32 strBytes][json][padding]
function readAsar(file) {
  const buf = fs.readFileSync(file);
  const headerSize = buf.readUInt32LE(4);
  const headerBuf = buf.subarray(8, 8 + headerSize);
  const strLen = headerBuf.readUInt32LE(4);
  const json = headerBuf.subarray(8, 8 + strLen).toString('utf8');
  return { buf, headerSize, dataStart: 8 + headerSize, tree: JSON.parse(json) };
}

function fileIntegrity(content) {
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  const blocks = [];
  for (let i = 0; i < content.length; i += BLOCK_SIZE) {
    blocks.push(crypto.createHash('sha256').update(content.subarray(i, i + BLOCK_SIZE)).digest('hex'));
  }
  if (!blocks.length) blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  return { algorithm: 'SHA256', hash, blockSize: BLOCK_SIZE, blocks };
}

const IGNORED = new Set(['.DS_Store', 'Thumbs.db', '.localized']);

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name) || entry.name.startsWith('._')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function collectEntries(tree) {
  const list = [];
  (function walk(node, prefix) {
    for (const [name, child] of Object.entries(node.files || {})) {
      const p = prefix ? `${prefix}/${name}` : name;
      if (child.files) walk(child, p);
      else list.push({ path: p, node: child });
    }
  })(tree, '');
  return list;
}

function removePath(tree, relPath) {
  const parts = relPath.split('/');
  const name = parts.pop();
  let node = tree;
  for (const seg of parts) {
    node = node.files?.[seg];
    if (!node) return;
  }
  if (node.files) delete node.files[name];
}

function ensureFileNode(tree, relPath) {
  const parts = relPath.split('/');
  const name = parts.pop();
  let node = tree;
  for (const seg of parts) {
    node.files ??= {};
    node.files[seg] ??= { files: {} };
    node = node.files[seg];
    if (!node.files) throw new Error(`路径冲突（既是文件又是目录）: ${seg}`);
  }
  node.files ??= {};
  node.files[name] = {};
  return node.files[name];
}

/**
 * 用磁盘上的 dist/ + dist-electron/ 替换 asar 里对应的两棵子树。
 * 返回新的整个 asar Buffer 和统计信息。
 */
function rebuildAsar(asar, projectRoot) {
  const tree = asar.tree;

  // 先摘掉旧节点，记下未改动 entries 的原始数据位置
  const oldEntries = collectEntries(tree);
  for (const e of oldEntries) {
    if (SYNC_PREFIXES.some((p) => e.path.startsWith(p))) removePath(tree, e.path);
  }

  // 把构建产物挂回去
  const added = [];
  for (const prefix of SYNC_PREFIXES) {
    const absDir = path.join(projectRoot, prefix.replace(/\/$/, ''));
    for (const rel of walkFiles(absDir)) {
      const relPath = prefix + rel;
      const full = path.join(absDir, rel);
      const content = fs.readFileSync(full);
      const node = ensureFileNode(tree, relPath);
      node.size = content.length;
      node.integrity = fileIntegrity(content);
      const unpacked = UNPACKED_PREFIXES.some((p) => relPath.startsWith(p));
      if (unpacked) node.unpacked = true;
      else node.offset = '0';
      added.push({ path: relPath, content, unpacked });
    }
  }

  // 按树序重排 offset；未改动文件直接引用旧 buffer 的切片
  const addedByPath = new Map(added.map((a) => [a.path, a]));
  const entries = collectEntries(tree);
  const chunks = [];
  let offset = 0;
  let keptBytes = 0;

  for (const { path: p, node } of entries) {
    if (node.link) continue;
    const fresh = addedByPath.get(p);
    if (fresh) {
      if (fresh.unpacked) continue;
      node.offset = String(offset);
      offset += fresh.content.length;
      chunks.push(fresh.content);
      continue;
    }
    if (node.unpacked) continue;
    const oldOffset = Number(node.offset);
    const oldSize = node.size;
    const slice = asar.buf.subarray(asar.dataStart + oldOffset, asar.dataStart + oldOffset + oldSize);
    node.offset = String(offset);
    offset += oldSize;
    keptBytes += oldSize;
    chunks.push(slice);
  }

  const headerStr = JSON.stringify(tree);
  const jsonBytes = Buffer.byteLength(headerStr, 'utf8');
  const paddedJsonLen = jsonBytes + ((4 - (jsonBytes % 4)) % 4);
  // [payloadSize = 4 + paddedJson][strLen][json][padding]
  const paddedHeader = Buffer.alloc(8 + paddedJsonLen);
  paddedHeader.writeUInt32LE(4 + paddedJsonLen, 0);
  paddedHeader.writeUInt32LE(jsonBytes, 4);
  paddedHeader.write(headerStr, 8, 'utf8');

  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(paddedHeader.length, 4);

  const out = Buffer.concat([sizeBuf, paddedHeader, ...chunks]);

  return {
    buffer: out,
    headerHash: crypto.createHash('sha256').update(headerStr, 'utf8').digest('hex'),
    synced: added,
    keptBytes,
  };
}

// ---------- 其它工具 ----------

/** 自底向上删除空目录，清理不再需要的 .unpacked 残留 */
function pruneEmptyDirs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name));
  }
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    /* ignore */
  }
}

function findInstalledApp(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`找不到应用: ${explicit}`);
    return path.resolve(explicit);
  }
  if (fs.existsSync(DEFAULT_APP)) return DEFAULT_APP;
  const r = spawnSync('mdfind', ["kMDItemCFBundleIdentifier == 'com.mogoyya.app'"], { encoding: 'utf8' });
  const hit = (r.stdout || '')
    .split('\n')
    .map((s) => s.trim())
    .find((p) => p.endsWith('.app') && fs.existsSync(p));
  if (hit) return hit;
  throw new Error(`找不到已安装的应用，请用 --app 指定路径（默认 ${DEFAULT_APP}）`);
}

function isAppRunning(appPath) {
  const r = spawnSync('pgrep', ['-f', `${appPath}/Contents/MacOS/`], { encoding: 'utf8' });
  return r.status === 0 && (r.stdout || '').trim().length > 0;
}

function backupOnce(appPath, resourcesDir) {
  const version = (() => {
    try {
      const plistPath = path.join(appPath, 'Contents/Info.plist');
      const r = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plistPath], {
        encoding: 'utf8',
      });
      return (r.stdout || '').trim() || 'unknown';
    } catch {
      return 'unknown';
    }
  })();
  const cacheRoot = path.join(os.homedir(), 'Library/Caches/moguya-patch');
  const slot = crypto.createHash('sha1').update(appPath).digest('hex').slice(0, 8);
  const dir = path.join(cacheRoot, `${version}-${slot}`);
  const asarBackup = path.join(dir, 'app.asar');
  if (fs.existsSync(asarBackup)) return dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(resourcesDir, 'app.asar'), asarBackup);
  fs.copyFileSync(path.join(appPath, 'Contents/Info.plist'), path.join(dir, 'Info.plist'));
  return dir;
}

function setPlistHash(appPath, hash) {
  const r = spawnSync(
    '/usr/libexec/PlistBuddy',
    ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${hash}`, path.join(appPath, 'Contents/Info.plist')],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) throw new Error(`更新 Info.plist 失败: ${r.stderr || r.stdout}`);
}

// ---------- 主流程 ----------

function main() {
  const argv = process.argv.slice(2);
  const noBuild = argv.includes('--no-build');
  const appArg = argv.indexOf('--app') >= 0 ? argv[argv.indexOf('--app') + 1] : undefined;

  const appPath = findInstalledApp(appArg);
  const resourcesDir = path.join(appPath, 'Contents/Resources');
  const asarPath = path.join(resourcesDir, 'app.asar');
  if (!fs.existsSync(asarPath)) throw new Error(`找不到 ${asarPath}`);

  if (isAppRunning(appPath)) {
    console.error(`\n应用正在运行：${appPath}\n请先退出（Cmd+Q）再执行，否则改的是磁盘上的包、跑的还是旧的。\n`);
    process.exit(1);
  }

  if (!noBuild) {
    console.log('▸ vite build …');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'build'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (r.status !== 0) throw new Error('vite build 失败');
  } else {
    console.log('▸ 跳过构建，使用现有 dist / dist-electron');
  }

  for (const prefix of SYNC_PREFIXES) {
    const p = path.join(ROOT, prefix);
    if (!fs.existsSync(p)) throw new Error(`缺少构建产物目录: ${p}`);
  }

  const asar = readAsar(asarPath);
  const before = {
    size: asar.buf.length,
    files: collectEntries(asar.tree).filter((e) => !e.node.link).length,
  };

  const result = rebuildAsar(asar, ROOT);

  const backupDir = backupOnce(appPath, resourcesDir);
  const tmpOut = `${asarPath}.new`;
  fs.writeFileSync(tmpOut, result.buffer);
  fs.chmodSync(tmpOut, 0o644);

  // 先把新的 unpacked 内容铺好，再换 asar（换的那一下尽量短）；
  // 不再 unpack 的文件要从 .unpacked 里清掉，避免新旧两份并存。
  for (const f of result.synced) {
    const dest = path.join(`${asarPath}.unpacked`, f.path);
    if (!f.unpacked) {
      if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content);
  }
  pruneEmptyDirs(`${asarPath}.unpacked`);

  fs.renameSync(tmpOut, asarPath);
  setPlistHash(appPath, result.headerHash);

  // ---- 回读校验 ----
  const check = readAsar(asarPath);
  const afterEntries = collectEntries(check.tree).filter((e) => !e.node.link);
  const syncedPaths = new Set(result.synced.map((s) => s.path));
  let mismatched = 0;
  for (const { path: p, node } of afterEntries) {
    if (!syncedPaths.has(p) || node.unpacked) continue;
    const content = check.buf.subarray(check.dataStart + Number(node.offset), check.dataStart + Number(node.offset) + node.size);
    const disk = fs.readFileSync(path.join(ROOT, p));
    if (crypto.createHash('sha256').update(content).digest('hex') !== crypto.createHash('sha256').update(disk).digest('hex')) {
      mismatched++;
    }
  }

  const fmt = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  console.log(`
✔ 已写回 ${appPath}
  同步文件   ${result.synced.length} 个（dist/ + dist-electron/）
  asar 体积  ${fmt(before.size)} → ${fmt(result.buffer.length)}
  文件数     ${before.files} → ${afterEntries.length}
  内容校验   ${mismatched} 个不匹配
  完整性哈希 ${result.headerHash}
  备份       ${backupDir}
`);
  process.exit(mismatched === 0 ? 0 : 1);
}

try {
  main();
} catch (e) {
  console.error(`\n✖ ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
