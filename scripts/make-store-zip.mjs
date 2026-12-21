// scripts/make-store-zip.mjs — 生成 Microsoft Edge Add-ons 商店提交包（纯 Node，无依赖）
// manifest.json 位于 zip 根，输出 Steam-Switcher-v{version}_{stamp}.zip
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { deflateRawSync } from 'zlib';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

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
  for (const name of readdirSync(dir).sort()) {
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

const entries = walk(EXT).map((f) => ({ name: f.rel, data: readFileSync(f.full) }));
const { time, date } = dosTime(new Date());
const chunks = [];
const central = [];
let offset = 0;
for (const e of entries) {
  const comp = deflateRawSync(e.data, { level: 9 });
  const crc = crc32(e.data);
  const nameBuf = Buffer.from(e.name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(e.data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  chunks.push(local, nameBuf, comp);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt16LE(time, 12);
  cd.writeUInt16LE(date, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(e.data.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(offset, 42);
  central.push(Buffer.concat([cd, nameBuf]));
  offset += local.length + nameBuf.length + comp.length;
}
const centralBuf = Buffer.concat(central);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(entries.length, 8);
eocd.writeUInt16LE(entries.length, 10);
eocd.writeUInt32LE(centralBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...chunks, centralBuf, eocd]);
const outName = `Steam-Switcher-v${manifest.version}_${stamp}.zip`;
const outPath = path.join(ROOT, outName);
writeFileSync(outPath, zip);
console.log('已生成 ' + outName + '（' + entries.length + ' 个条目，' + statSync(outPath).size + ' 字节）');
if (!entries.some((e) => e.name === 'manifest.json')) { console.error('商店包缺少根目录 manifest.json'); process.exit(1); }

// 根目录只保留本次生成的包，其余 Steam-Switcher-v*.zip 移入 archive 留档
const ARCHIVE_DIR = path.join(ROOT, 'archive');
for (const name of readdirSync(ROOT).sort()) {
  if (name === outName || !/^Steam-Switcher-v.+\.zip$/.test(name)) continue;
  const src = path.join(ROOT, name);
  if (!statSync(src).isFile()) continue;
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  renameSync(src, path.join(ARCHIVE_DIR, name));
  console.log('已归档 ' + name);
}
