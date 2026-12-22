import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

interface Entry {
  name: Buffer;
  data: Buffer;
  compressed: Buffer;
  method: number;
  crc: number;
  mode: number;
  offset: number;
}

function listFiles(dir: string, skip: (rel: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(dir, full);
    if (skip(rel)) continue;
    if (entry.isDirectory()) {
      for (const child of listFiles(full, (r) => skip(join(rel, r)))) out.push(join(entry.name, child));
    } else if (entry.isFile()) {
      out.push(entry.name);
    }
  }
  return out.sort();
}

/** 把目录打成 zip（保留 Unix 权限位，scf_bootstrap 需要 0755），返回 Buffer */
export function zipDirectory(dir: string, options: { skip?: (rel: string) => boolean } = {}): Buffer {
  const skip = options.skip ?? ((rel: string) => rel.startsWith('.'));
  const files = listFiles(dir, skip);
  const entries: Entry[] = [];
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const full = join(dir, file);
    const data = readFileSync(full);
    const deflated = deflateRawSync(data);
    const useDeflate = deflated.length < data.length;
    const entry: Entry = {
      name: Buffer.from(file.split(sep).join('/'), 'utf8'),
      data,
      compressed: useDeflate ? deflated : data,
      method: useDeflate ? 8 : 0,
      crc: crc32(data) >>> 0,
      mode: statSync(full).mode & 0o777,
      offset,
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(entry.crc, 14);
    local.writeUInt32LE(entry.compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(entry.name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, entry.name, entry.compressed);
    offset += local.length + entry.name.length + entry.compressed.length;
    entries.push(entry);
  }
  const centralStart = offset;
  for (const entry of entries) {
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by Unix, v2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(entry.crc, 16);
    central.writeUInt32LE(entry.compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(entry.name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((0o100000 | entry.mode) << 16) >>> 0, 38);
    central.writeUInt32LE(entry.offset, 42);
    chunks.push(central, entry.name);
    offset += central.length + entry.name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(offset - centralStart, 12);
  end.writeUInt32LE(centralStart, 16);
  chunks.push(end);
  return Buffer.concat(chunks);
}
