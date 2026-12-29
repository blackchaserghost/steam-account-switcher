// scripts/edge-publish.mjs — 调用 Microsoft Edge Add-ons Publish API 上传商店包并提交审核
// 用法：node scripts/edge-publish.mjs [store-zip]
// 环境变量：EDGE_CLIENT_ID、EDGE_API_KEY（必需）；EDGE_PRODUCT_ID、EDGE_PUBLISH_NOTES、EDGE_POLL_MS、EDGE_TIMEOUT_MS（可选）
import { readFileSync, existsSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.addons.microsoftedge.microsoft.com';
const PRODUCT_ID = process.env.EDGE_PRODUCT_ID || '7ff005d3-04f8-476c-be2f-ea28d57e1211';
const CLIENT_ID = process.env.EDGE_CLIENT_ID || '';
const API_KEY = process.env.EDGE_API_KEY || '';
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));

if (!CLIENT_ID || !API_KEY) {
  console.log('EDGE_CLIENT_ID 或 EDGE_API_KEY 未配置，跳过商店发布');
  process.exit(0);
}
function defaultZipPath() {
  const prefix = `Steam-Switcher-v${manifest.version}_`;
  const names = readdirSync(ROOT).filter((n) => n.startsWith(prefix) && n.endsWith('.zip')).sort();
  return names.length ? path.join(ROOT, names[names.length - 1]) : '';
}
const zipPath = process.argv[2] ? path.resolve(process.argv[2]) : defaultZipPath();
if (!zipPath || !existsSync(zipPath)) {
  console.error('找不到商店包：' + (zipPath || `Steam-Switcher-v${manifest.version}_*.zip`));
  process.exit(1);
}
const AUTH = { Authorization: `ApiKey ${API_KEY}`, 'X-ClientID': CLIENT_ID };
const POLL_MS = Number(process.env.EDGE_POLL_MS || 15000);
const TIMEOUT_MS = Number(process.env.EDGE_TIMEOUT_MS || 30 * 60 * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function opIdFromLocation(location) {
  if (!location) return '';
  const clean = String(location).split('?')[0];
  return clean.substring(clean.lastIndexOf('/') + 1);
}
function readStatus(text) {
  try {
    const data = JSON.parse(text);
    return String(data.status || data.Status || '');
  } catch {
    return '';
  }
}
function isInProgressSubmission(text) {
  try {
    const data = JSON.parse(text);
    return String(data.errorCode || data.ErrorCode || '').toLowerCase() === 'inprogresssubmission';
  } catch {
    return false;
  }
}
function inProgressError() {
  const err = new Error('已有提交正在审核，本次跳过发布');
  err.inProgress = true;
  return err;
}
async function poll(basePath, opId, label) {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const res = await fetch(`${API}${basePath}/operations/${opId}`, { headers: AUTH });
    const text = await res.text();
    const status = readStatus(text);
    console.log(`${label}：HTTP ${res.status} 状态 ${status || '未知'}`);
    if (!res.ok) throw new Error(`${label}查询失败：HTTP ${res.status} ${text.slice(0, 500)}`);
    if (/^succeeded$/i.test(status)) return;
    if (/^(failed|failedinprogress|cancelled|canceled)$/i.test(status)) {
      if (isInProgressSubmission(text)) throw inProgressError();
      throw new Error(`${label}失败：${text.slice(0, 1000)}`);
    }
    if (Date.now() >= deadline) throw new Error(`${label}超时`);
    await sleep(POLL_MS);
  }
}

async function main() {
  console.log('上传商店包：' + path.basename(zipPath));
  const pkg = readFileSync(zipPath);
  const upRes = await fetch(`${API}/v1/products/${PRODUCT_ID}/submissions/draft/package`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/zip' },
    body: pkg,
  });
  const upText = await upRes.text();
  if (upRes.status !== 202 && !upRes.ok) throw new Error(`上传失败：HTTP ${upRes.status} ${upText.slice(0, 500)}`);
  const upOp = opIdFromLocation(upRes.headers.get('location') || '');
  console.log(`上传响应 HTTP ${upRes.status}，操作 ${upOp || '无'}`);
  if (!upOp) {
    if (/^succeeded$/i.test(readStatus(upText))) return submit();
    throw new Error('上传响应缺少操作 ID：' + upText.slice(0, 500));
  }
  await poll(`/v1/products/${PRODUCT_ID}/submissions/draft/package`, upOp, '上传');
  await submit();
}

async function submit() {
  const notes = process.env.EDGE_PUBLISH_NOTES || `Release v${manifest.version}`;
  const res = await fetch(`${API}/v1/products/${PRODUCT_ID}/submissions`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes }),
  });
  const text = await res.text();
  if (res.status !== 202 && !res.ok) {
    if (isInProgressSubmission(text)) throw inProgressError();
    throw new Error(`提交发布失败：HTTP ${res.status} ${text.slice(0, 500)}`);
  }
  const opId = opIdFromLocation(res.headers.get('location') || '');
  console.log(`发布响应 HTTP ${res.status}，操作 ${opId || '无'}`);
  if (opId) await poll(`/v1/products/${PRODUCT_ID}/submissions`, opId, '发布');
  console.log('商店发布请求已提交审核');
}

main().catch((err) => {
  if (err && err.inProgress) {
    console.log(err.message);
    process.exit(3);
  }
  console.error(err.message || String(err));
  process.exit(1);
});
