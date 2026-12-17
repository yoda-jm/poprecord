/**
 * Streaming ZIP writer, STORE only (audio does not compress), no data descriptors: each entry's
 * CRC is computed in a first pass over its source, then the data is streamed. Sizes < 4 GiB.
 * Readable by macOS Archive Utility, Windows Explorer and unzip.
 */
import type { Writable } from "node:stream";
import { crc32 } from "node:zlib";

export interface ZipEntry {
  name: string;
  size: number;
  /** Called twice (CRC pass, then data pass); must yield exactly `size` bytes. */
  open: () => AsyncIterable<Buffer>;
}

function dosTime(d: Date): [number, number] {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

async function write(out: Writable, b: Buffer): Promise<void> {
  if (!out.write(b)) await new Promise<void>((ok) => out.once("drain", () => ok()));
}

/** Total archive size, to send a Content-Length before streaming. */
export function zipSize(entries: { name: string; size: number }[]): number {
  let n = 22;
  for (const e of entries) {
    const nl = Buffer.byteLength(e.name);
    n += 30 + nl + e.size + 46 + nl;
  }
  return n;
}

export async function writeZip(out: Writable, entries: ZipEntry[]): Promise<void> {
  const [time, date] = dosTime(new Date());
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    let crc = 0;
    let seen = 0;
    for await (const chunk of e.open()) {
      crc = crc32(chunk, crc);
      seen += chunk.length;
    }
    if (seen !== e.size) throw new Error(`zip: ${e.name}: ${seen} bytes, expected ${e.size}`);
    const name = Buffer.from(e.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(e.size, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    await write(out, local);
    await write(out, name);
    for await (const chunk of e.open()) await write(out, chunk);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12);
    c.writeUInt16LE(date, 14);
    c.writeUInt32LE(crc >>> 0, 16);
    c.writeUInt32LE(e.size, 20);
    c.writeUInt32LE(e.size, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += 30 + name.length + e.size;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  await write(out, cd);
  await write(out, end);
}
