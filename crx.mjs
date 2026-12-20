// crx.mjs — 打包 CRX3（纯 Node，无依赖）
// 用法：node crx.mjs
// 为什么不用 chrome.exe --pack-extension：它要求本机装有 Chrome 且会写出到固定目录，
// 这里用 keys/steam-switcher-signing.pem 自己签，产物固定落在工程根，可重复、可校验。
//
// CRX3 布局（Chromium components/crx_file/crx3.proto + crx_verifier.cc）：
//   "Cr24" | u32le(version=3) | u32le(header_len) | header(protobuf) | payload(zip)
//   签名对象 = "CRX3 SignedData\0" | u32le(len(signed_header_data)) | signed_header_data | payload
//   算法     = RSA PKCS#1 v1.5 + SHA-256
//   扩展 ID  = sha256(公钥 SPKI DER) 前 16 字节，每半字节映射到 a..p
import { readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { deflateRawSync, inflateRawSync } from 'zlib';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, 'extension');
const KEY = path.join(__dirname, 'keys', 'steam-switcher-signing.pem');
const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));

// ---- 基础工具 ----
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
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

// ---- protobuf（只用手写的小子集）----
function varint(n) {
  const out = [];
  while (n >= 0x80) { out.push((n & 0x7F) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}
function readVarint(buf, pos) {
  let n = 0, shift = 0;
  for (;;) {
    const b = buf[pos.i++];
    n += (b & 0x7F) * Math.pow(2, shift);
    if (!(b & 0x80)) return n;
    shift += 7;
  }
}
const pbBytes = (field, buf) => Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf]);
function pbParse(buf) {
  const pos = { i: 0 }, out = [];
  while (pos.i < buf.length) {
    const tag = readVarint(buf, pos);
    const field = Math.floor(tag / 8), wire = tag & 7;
    if (wire !== 2) throw new Error('protobuf: 只支持 length-delimited，遇到 wire=' + wire);
    const len = readVarint(buf, pos);
    out.push({ field, bytes: buf.subarray(pos.i, pos.i + len) });
    pos.i += len;
  }
  return out;
}

// ---- ZIP 载荷：扩展文件放在 ZIP 根（不是 extension/ 子目录）----
function buildZip() {
  const entries = walk(EXT).map((f) => ({ name: f.rel, data: readFileSync(f.full) }));
  const { time, date } = dosTime(new Date());
  const chunks = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const comp = deflateRawSync(e.data, { level: 9 });
    const crc = crc32(e.data);
    const nameBuf = Buffer.from(e.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);   // UTF-8 条目名
    local.writeUInt16LE(8, 8);        // deflate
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
  return { zip: Buffer.concat([...chunks, centralBuf, eocd]), count: entries.length };
}

// ---- 组装 CRX3 ----
const privateKey = crypto.createPrivateKey(readFileSync(KEY));
const publicKeyDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
const crxId = sha256(publicKeyDer).subarray(0, 16);
const signedHeaderData = pbBytes(1, crxId);          // SignedData{ crx_id = 1 }
const { zip, count } = buildZip();
const signedData = Buffer.concat([
  Buffer.from('CRX3 SignedData\x00', 'latin1'),
  u32le(signedHeaderData.length),
  signedHeaderData,
  zip,
]);
const signature = crypto.sign('sha256', signedData, privateKey);
const proof = Buffer.concat([pbBytes(1, publicKeyDer), pbBytes(2, signature)]);   // AsymmetricKeyProof
const header = Buffer.concat([pbBytes(2, proof), pbBytes(10000, signedHeaderData)]); // CrxFileHeader
const crx = Buffer.concat([Buffer.from('Cr24', 'latin1'), u32le(3), u32le(header.length), header, zip]);

const ABC = 'abcdefghijklmnop';
const extId = [...crxId].map((b) => ABC[b >> 4] + ABC[b & 15]).join('');
const crxName = `Steam-Switcher-v${manifest.version}.crx`;
const crxPath = path.join(__dirname, crxName);
writeFileSync(crxPath, crx);

// ---- 自检：全部基于「刚写进磁盘的那份字节」，不看内存变量 ----
const disk = readFileSync(crxPath);
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); return ok; };

// 1) 文件级魔数与头长
check(disk.subarray(0, 4).toString('latin1') === 'Cr24', '魔数不是 Cr24');
check(disk.readUInt32LE(4) === 3, '版本不是 3');
const headerLen = disk.readUInt32LE(8);
const diskHeader = disk.subarray(12, 12 + headerLen);
const diskPayload = disk.subarray(12 + headerLen);
check(diskPayload.subarray(0, 4).toString('hex') === '504b0304', '载荷不是 ZIP');

// 2) 从文件里的 protobuf 取公钥/签名/signed_header_data，重建签名对象并验签
const hFields = pbParse(diskHeader);
const proofField = hFields.find((f) => f.field === 2);
const shdField = hFields.find((f) => f.field === 10000);
check(!!proofField && !!shdField, '头部缺少 sha256_with_rsa 或 signed_header_data');
const pFields = pbParse(proofField.bytes);
const diskPub = pFields.find((f) => f.field === 1).bytes;
const diskSig = pFields.find((f) => f.field === 2).bytes;
const diskShd = shdField.bytes;
const rebuilt = Buffer.concat([
  Buffer.from('CRX3 SignedData\x00', 'latin1'),
  u32le(diskShd.length),
  diskShd,
  diskPayload,
]);
check(
  crypto.verify('sha256', rebuilt, crypto.createPublicKey({ key: diskPub, format: 'der', type: 'spki' }), diskSig),
  '用文件里的公钥验签失败'
);
check(sha256(diskPub).subarray(0, 16).equals(crxId), '扩展 ID 与头部公钥不匹配');
check(pbParse(diskShd)[0].bytes.equals(crxId), 'signed_header_data.crx_id 与公钥不匹配');

// 3) 载荷逐条目 re-inflate，与 extension/ 源文件逐字节对拍
let pos = 0, unpacked = 0;
while (pos < diskPayload.length - 22) {
  if (diskPayload.readUInt32LE(pos) !== 0x04034b50) break;
  const method = diskPayload.readUInt16LE(pos + 8);
  const crc = diskPayload.readUInt32LE(pos + 14);
  const compSize = diskPayload.readUInt32LE(pos + 18);
  const rawSize = diskPayload.readUInt32LE(pos + 22);
  const nameLen = diskPayload.readUInt16LE(pos + 26);
  const extraLen = diskPayload.readUInt16LE(pos + 28);
  const name = diskPayload.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
  const body = diskPayload.subarray(pos + 30 + nameLen + extraLen, pos + 30 + nameLen + extraLen + compSize);
  const raw = method === 8 ? inflateRawSync(body) : body;
  let src = null;
  try { src = readFileSync(path.join(EXT, name)); } catch { /* 源文件不存在 */ }
  check(!!src, '载荷里有源目录不存在的条目 ' + name);
  check(!!src && raw.equals(src), '条目与源文件不一致 ' + name);
  check(crc32(raw) === crc, '条目 CRC32 不符 ' + name);
  check(raw.length === rawSize, '条目原始长度不符 ' + name);
  unpacked++;
  pos += 30 + nameLen + extraLen + compSize;
}
check(unpacked === count, `载荷条目数 ${unpacked} 与写入时 ${count} 对不上`);

console.log('已生成 ' + crxName + `（${count} 个条目，${disk.length} 字节，头部 ${headerLen} 字节）`);
console.log('扩展 ID：' + extId);
console.log('载荷条目：' + walk(EXT).map((f) => f.rel).join(' '));
console.log(problems.length === 0 ? '自检：全部通过' : '自检：失败 ' + problems.length + ' 项\n  - ' + problems.join('\n  - '));
if (problems.length) process.exit(1);
