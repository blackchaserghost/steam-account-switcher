// verify_ext.mjs — 交付前检查：行为测试 + 打包一致性（逐字节哈希比对）
// 用法：node verify_ext.mjs
// 说明：真正的行为断言在 tests/run-tests.mjs 里（mock chrome 跑真实流程），
//       这里额外校验「发布 zip 与当前源码逐字节一致」且条目名符合 ZIP 规范。
import { execFileSync } from 'child_process';
import { readdirSync, statSync, readFileSync } from 'fs';
import { createHash } from 'crypto';
import { inflateRawSync } from 'zlib';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let fail = 0;
function ok(cond, msg, extra) {
  console.log((cond ? '  PASS  ' : '  FAIL  ') + msg + (cond || !extra ? '' : '  → ' + extra));
  if (!cond) fail++;
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

console.log('== 1. 行为测试（tests/run-tests.mjs）==');
try {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'tests', 'run-tests.mjs')], { encoding: 'utf8' });
  const line = (out.split('\n').find((l) => l.includes('结果:')) || '').trim();
  const m = line.match(/PASS=(\d+)\s+FAIL=(\d+)/);
  ok(!!m && Number(m[2]) === 0, 'tests/run-tests.mjs 全绿', line);
} catch (e) {
  ok(false, 'tests/run-tests.mjs 全绿', (e.stdout || e.message || '').toString().split('\n').slice(-6).join(' | '));
}

console.log('== 2. 打包一致性 ==');
const EXT = path.join(__dirname, 'extension');
const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
ok(manifest.version === '1.2.1', 'manifest.version = ' + manifest.version);
const zips = readdirSync(__dirname).filter((f) => f.endsWith('.zip'));
ok(zips.length === 1, '目录里只有一个发布 zip', zips.join(','));

// 解析 zip：条目名 + 解压后内容的 sha256
function readZipEntries(file) {
  const buf = readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('未找到 zip EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录记录损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    // 读 local header 拿数据
    const lhNameLen = buf.readUInt16LE(localOff + 26);
    const lhExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lhNameLen + lhExtraLen;
    const comp = buf.slice(dataStart, dataStart + compSize);
    const raw = method === 0 ? comp : inflateRawSync(comp);
    if (raw.length !== rawSize) throw new Error('条目长度不符: ' + name);
    out.push({ name, size: rawSize, sha: sha(raw) });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

if (zips.length === 1) {
  const zipPath = path.join(__dirname, zips[0]);
  ok(zips[0].includes('v' + manifest.version), 'zip 文件名包含版本号 ' + manifest.version, zips[0]);
  let entries = [];
  try { entries = readZipEntries(zipPath); } catch (e) { ok(false, '能解析 zip', e.message); }
  ok(entries.length > 0 && entries.every((e) => !e.name.includes('\\')), 'zip 条目名全部使用 "/"（符合 ZIP 规范）',
    entries.filter((e) => e.name.includes('\\')).map((e) => e.name).join(','));
  const zipMap = new Map(entries.map((e) => [e.name, e]));

  const walk = (dir, base = '') => {
    const out = [];
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = base ? base + '/' + name : name;
      if (statSync(full).isDirectory()) out.push(...walk(full, rel));
      else out.push(rel);
    }
    return out;
  };
  const srcFiles = walk(EXT);
  let mismatched = 0;
  for (const rel of srcFiles) {
    const src = readFileSync(path.join(EXT, rel));
    const e = zipMap.get('extension/' + rel);
    if (!e || e.sha !== sha(src)) {
      mismatched++;
      console.log('       不一致: ' + rel + '（' + (!e ? 'zip 中缺失' : 'sha 不同') + '）');
    }
  }
  ok(mismatched === 0, 'zip 内 extension/ 与源码逐字节一致（' + srcFiles.length + ' 个文件，SHA-256 比对）');
  ok(zipMap.has('README.md'), 'zip 内含 README.md');
  ok(![...zipMap.keys()].some((k) => /(^|\/)(tests|archive|backup_|CHROMEWEBSTORE)/.test(k)), 'zip 未包含测试/归档/备份/商店文档');
}

console.log('\n==== 交付检查: ' + (fail ? 'FAIL=' + fail : '全部通过') + ' ====');
process.exit(fail ? 1 : 0);
