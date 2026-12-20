// pack.mjs — 打包发布 zip（纯 Node，无依赖）
// 用法：node pack.mjs
// 为什么不用 Compress-Archive：Windows PowerShell 的 Compress-Archive 会写出 `extension\auth.js`
// 这种反斜杠条目名，违反 ZIP 规范（APPNOTE 4.4.17.1 要求 '/'），跨平台解包会出问题。
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'fs';
import { deflateRawSync } from 'zlib';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, 'extension');
const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));

// ---- CRC32 ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0 ^ (-1);
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ (-1)) >>> 0;
}

function walk(dir, base = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    if (statSync(full).isDirectory()) out.push(...walk(full, rel));
    else out.push({ rel, full });
  }
  return out;
}
function dosTime(d) {
  const time = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF;
  const date = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
  return { time, date };
}

const entries = [];
for (const f of walk(EXT)) entries.push({ name: 'extension/' + f.rel, data: readFileSync(f.full) });
entries.push({ name: 'README.md', data: readFileSync(path.join(__dirname, 'README.md')) });
const crxName = `Steam-Switcher-v${manifest.version}.crx`;
const crxPath = path.join(__dirname, crxName);
if (existsSync(crxPath)) entries.push({ name: crxName, data: readFileSync(crxPath) });

const now = new Date();
const { time, date } = dosTime(now);
const chunks = [];
const central = [];
let offset = 0;

for (const e of entries) {
  const raw = e.data;
  const comp = deflateRawSync(raw, { level: 9 });
  const crc = crc32(raw);
  const nameBuf = Buffer.from(e.name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);          // version needed
  local.writeUInt16LE(0x0800, 6);      // UTF-8 名称
  local.writeUInt16LE(8, 8);           // deflate
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);          // extra
  chunks.push(local, nameBuf, comp);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);             // version made by
  cd.writeUInt16LE(20, 6);             // version needed
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt16LE(time, 12);
  cd.writeUInt16LE(date, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);             // extra
  cd.writeUInt16LE(0, 32);             // comment
  cd.writeUInt16LE(0, 34);             // disk
  cd.writeUInt16LE(0, 36);             // internal attrs
  cd.writeUInt32LE(0, 38);             // external attrs
  cd.writeUInt32LE(offset, 42);        // local header offset
  central.push(Buffer.concat([cd, nameBuf]));

  offset += local.length + nameBuf.length + comp.length;
}

const centralBuf = Buffer.concat(central);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(entries.length, 8);
eocd.writeUInt16LE(entries.length, 10);
eocd.writeUInt32LE(centralBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);

// 旧 zip 归档
const archive = path.join(__dirname, 'archive');
if (!existsSync(archive)) mkdirSync(archive);
for (const f of readdirSync(__dirname)) {
  if (f.endsWith('.zip')) {
    try { writeFileSync(path.join(archive, f), readFileSync(path.join(__dirname, f))); rmSync(path.join(__dirname, f)); } catch (e) {}
  }
}

const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const zipName = `Steam账户切换助手_v${manifest.version}_${stamp}.zip`;
const zipPath = path.join(__dirname, zipName);
writeFileSync(zipPath, Buffer.concat([...chunks, centralBuf, eocd]));
console.log('已生成 ' + zipName + '（' + entries.length + ' 个条目，' + statSync(zipPath).size + ' 字节）');
console.log('条目名全部使用 "/"：' + entries.every((e) => !e.name.includes('\\')));
