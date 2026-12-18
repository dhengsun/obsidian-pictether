import { crc32 } from 'node:zlib';
import type { ByteSource } from './storage';

export interface ZipEntry {
  name: string;
  source: ByteSource;
  mtime?: Date;
}

const UTF8_FLAG = 0x0800;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const FLAGS = UTF8_FLAG | DATA_DESCRIPTOR_FLAG;

function dosTime(date: Date): { time: number; day: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const day =
    (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}

/** Zero-dependency streaming STORE ZIP writer (UTF-8 filenames + data descriptors). */
export async function writeZip(
  entries: ZipEntry[],
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const central: {
    name: Buffer;
    crc: number;
    size: number;
    offset: number;
    time: number;
    day: number;
  }[] = [];
  let offset = 0;
  const emit = async (chunk: Uint8Array) => {
    await write(chunk);
    offset += chunk.byteLength;
  };
  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    if (name.length > 0xffff) throw new Error('ZIP entry name is too long.');
    const { time, day } = dosTime(entry.mtime ?? new Date());
    const entryOffset = offset;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(FLAGS, 6);
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(day, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(0, 18);
    localHeader.writeUInt32LE(0, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    await emit(localHeader);
    await emit(name);

    let crc = 0;
    let size = 0;
    for await (const chunk of entry.source) {
      if (!chunk.byteLength) continue;
      crc = crc32(chunk, crc);
      size += chunk.byteLength;
      if (size > 0xffffffff) throw new Error('ZIP entry exceeds 4 GiB limit.');
      await emit(chunk);
    }

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(size >>> 0, 8);
    descriptor.writeUInt32LE(size >>> 0, 12);
    await emit(descriptor);

    central.push({ name, crc: crc >>> 0, size: size >>> 0, offset: entryOffset, time, day });
  }

  const centralStart = offset;
  for (const record of central) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(FLAGS, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(record.time, 12);
    header.writeUInt16LE(record.day, 14);
    header.writeUInt32LE(record.crc, 16);
    header.writeUInt32LE(record.size, 20);
    header.writeUInt32LE(record.size, 24);
    header.writeUInt16LE(record.name.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(record.offset >>> 0, 42);
    await emit(header);
    await emit(record.name);
  }
  const centralSize = offset - centralStart;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(centralSize >>> 0, 12);
  eocd.writeUInt32LE(centralStart >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  await emit(eocd);
}
