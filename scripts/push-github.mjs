// scripts/push-github.mjs — 本地打包，推送源码到 main，并把带时间码的 zip 上传到 GitHub Release
// 用法：node scripts/push-github.mjs [--dry-run]
// 环境变量：GH_BIN（gh 可执行文件，默认 gh）、GH_CONFIG_DIR（gh 配置目录）、GH_REPO（默认 blackchaserghost/steam-account-switcher）
import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');
const REPO = process.env.GH_REPO || 'blackchaserghost/steam-account-switcher';
const GH = process.env.GH_BIN || 'gh';
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
const VERSION = manifest.version;
const TAG = `v${VERSION}`;
const ZIP_PREFIX = `Steam-Switcher-v${VERSION}_`;

const SOURCE_DIRS = ['extension', 'tests', 'scripts', '.github'];
const ROOT_FILES = ['README.md', 'privacy.html', 'crx.mjs', 'pack.mjs', 'package.json', 'verify_ext.mjs', '.gitignore'];

function gh(args) {
  return execFileSync(GH, args, { cwd: ROOT, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function git(args, cwd, extraEnv = {}) {
  return execFileSync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
function fail(msg) {
  console.error(msg);
  process.exit(1);
}

let latestTag = '';
try {
  latestTag = gh(['release', 'list', '--repo', REPO, '--limit', '1', '--json', 'tagName', '--jq', '.[0].tagName // empty']);
} catch (err) {
  const stderr = err.stderr ? String(err.stderr) : '';
  fail('读取 GitHub Release 失败：' + (stderr.trim() || err.message));
}
let latestAssets = [];
if (latestTag) {
  try {
    const info = JSON.parse(gh(['release', 'view', latestTag, '--repo', REPO, '--json', 'assets']));
    latestAssets = (info.assets || []).map((a) => a.name);
  } catch (err) {
    fail('读取 Release 资产失败：' + (err.stderr ? String(err.stderr).trim() : err.message));
  }
}

let zipName = '';
if (DRY) {
  const local = readdirSync(ROOT).filter((n) => n.startsWith(ZIP_PREFIX) && n.endsWith('.zip')).sort();
  zipName = local.length ? local[local.length - 1] : '(将由 make-store-zip 生成)';
} else {
  let out = '';
  try {
    out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'make-store-zip.mjs')], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    fail('打包失败：' + (err.stderr ? String(err.stderr).trim() : err.message));
  }
  const m = out.match(/已生成\s+(\S+\.zip)/);
  if (!m) fail('未能从打包输出解析 zip 文件名：' + out.trim());
  zipName = m[1];
  if (!zipName.startsWith(ZIP_PREFIX) || !/_\d{8}-\d{6}\.zip$/.test(zipName)) fail('打包文件名不含预期的时间码：' + zipName);
  if (!existsSync(path.join(ROOT, zipName))) fail('找不到打包产物：' + zipName);
  console.log('打包完成：' + zipName);
}

let action = '';
if (!latestTag) {
  action = 'create';
} else {
  const cmp = cmpVersion(VERSION, latestTag.replace(/^v/, ''));
  if (cmp < 0) fail(`本地版本 ${VERSION} 低于最新 Release ${latestTag}，中止发布`);
  if (cmp === 0) action = latestAssets.includes(zipName) ? 'none' : 'upload';
  else action = 'create';
}

console.log(`当前版本 ${VERSION}，最新 Release ${latestTag || '无'}，计划：${{ create: '新建 Release 并上传 zip', upload: '向现有 Release 追加 zip', none: '无需上传' }[action]}`);
if (DRY) {
  console.log('dry-run：不打包、不提交、不上传');
  if (action === 'upload') console.log('将执行：gh release upload ' + latestTag + ' ' + zipName);
  if (action === 'create') console.log('将执行：gh release create ' + TAG + ' ' + zipName + ' --target main --title ' + TAG + ' --latest');
  process.exit(0);
}

const token = gh(['auth', 'token']);
if (!token) fail('未取得 GitHub 登录凭据，请先登录 gh');
const work = mkdtempSync(path.join(tmpdir(), 'steam-release-'));
try {
  git(['clone', '--depth', '1', `https://github.com/${REPO}.git`, work], ROOT);
  for (const d of SOURCE_DIRS) {
    rmSync(path.join(work, d), { recursive: true, force: true });
    cpSync(path.join(ROOT, d), path.join(work, d), { recursive: true });
  }
  for (const f of ROOT_FILES) {
    if (existsSync(path.join(ROOT, f))) cpSync(path.join(ROOT, f), path.join(work, f));
  }
  git(['add', '-A'], work);
  const status = git(['status', '--porcelain'], work);
  if (status) {
    git(['config', 'user.name', 'blackchaserghost'], work);
    git(['config', 'user.email', 'blackchaserghost@users.noreply.github.com'], work);
    git(['commit', '-m', `Release ${TAG}`], work);
    const header = 'http.extraheader=AUTHORIZATION: basic ' + Buffer.from(`x-access-token:${token}`).toString('base64');
    git(['-c', header, 'push', 'origin', 'main'], work);
    console.log('源码已推送到 main');
  } else {
    console.log('源码无变化，跳过提交');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

try {
  if (action === 'upload') {
    gh(['release', 'upload', latestTag, path.join(ROOT, zipName), '--repo', REPO]);
    console.log(`已上传 ${zipName} 到 Release ${latestTag}`);
  } else if (action === 'create') {
    gh(['release', 'create', TAG, path.join(ROOT, zipName), '--repo', REPO, '--target', 'main', '--title', TAG, '--notes', `Steam Account Switcher ${TAG}`, '--latest']);
    console.log(`已创建 Release ${TAG} 并设为 Latest，资产 ${zipName}`);
  } else {
    console.log('该 zip 已存在于 Release，无需上传');
  }
  console.log(`Release 地址：https://github.com/${REPO}/releases/tag/${action === 'upload' ? latestTag : TAG}`);
} catch (err) {
  fail('上传 Release 失败：' + (err.stderr ? String(err.stderr).trim() : err.message));
}
