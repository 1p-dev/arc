import fs from "node:fs";

/**
 * Minimal V8 .heapsnapshot reader for retention tests: counts string heap
 * NODES whose content starts with a given prefix.
 *
 * Distinct nodes with identical content count separately -- the snapshot's
 * strings TABLE dedupes content, the node array does not -- and that is
 * exactly the retention signal this exists for: one document alive N times is
 * N string nodes (see private-repo/1p/plans/gateway-memory-retention/details/retainer-hunt.md).
 *
 * Parses the integer arrays straight out of the file buffer instead of
 * JSON.parse on the whole snapshot, so a multi-hundred-MB test snapshot stays
 * cheap to scan.
 */
export function countHeapStringNodesByPrefix(snapshotPath: string, prefixes: readonly string[]): Map<string, number> {
  const buf = fs.readFileSync(snapshotPath);

  const findSection = (name: string, from = 0): number => {
    const marker = Buffer.from(`"${name}":`);
    const at = buf.indexOf(marker, from);
    if (at < 0) {
      throw new Error(`heap snapshot section "${name}" not found`);
    }
    return at + marker.length;
  };

  const snapshotAt = findSection("snapshot");
  const nodesAt = findSection("nodes", snapshotAt);
  const edgesAt = findSection("edges", nodesAt);
  const stringsAt = findSection("strings", edgesAt);

  const metaJson = buf
    .toString("utf8", snapshotAt, buf.indexOf(Buffer.from('"nodes":'), snapshotAt))
    .replace(/,\s*$/, "");
  const snapshotMeta = JSON.parse(metaJson) as {
    meta: { node_fields: string[]; node_types: string[][] };
    node_count: number;
  };
  const NF = snapshotMeta.meta.node_fields.length;
  const F_TYPE = snapshotMeta.meta.node_fields.indexOf("type");
  const F_NAME = snapshotMeta.meta.node_fields.indexOf("name");
  const STRING_TYPE = snapshotMeta.meta.node_types[0].indexOf("string");
  const nodeCount = snapshotMeta.node_count;

  // Decode the flat nodes integer array.
  const nodes = new Float64Array(nodeCount * NF);
  {
    let i = nodesAt;
    while (buf[i] !== 0x5b) {
      i++;
    }
    i++;
    let n = 0;
    let cur = 0;
    let inNum = false;
    for (; i < buf.length && n < nodes.length; i++) {
      const c = buf[i];
      if (c >= 0x30 && c <= 0x39) {
        cur = cur * 10 + (c - 0x30);
        inNum = true;
      } else if (c === 0x5d) {
        if (inNum) {
          nodes[n++] = cur;
        }
        break;
      } else if (inNum) {
        nodes[n++] = cur;
        cur = 0;
        inNum = false;
      }
    }
    if (n !== nodes.length) {
      throw new Error(`heap snapshot nodes array truncated: ${n}/${nodes.length}`);
    }
  }

  // Index the strings array by byte offset (content start per string id).
  const stringStarts: number[] = [];
  const stringEnds: number[] = [];
  {
    let i = stringsAt;
    while (buf[i] !== 0x5b) {
      i++;
    }
    i++;
    let inStr = false;
    let start = 0;
    for (; i < buf.length; i++) {
      const c = buf[i];
      if (!inStr) {
        if (c === 0x22) {
          inStr = true;
          start = i + 1;
        } else if (c === 0x5d) {
          break;
        }
      } else if (c === 0x5c) {
        i++;
      } else if (c === 0x22) {
        inStr = false;
        stringStarts.push(start);
        stringEnds.push(i);
      }
    }
  }

  // Raw-byte prefix check against the JSON-encoded content. Safe for prefixes
  // without characters JSON escapes (quotes, backslashes, control chars).
  const prefixBytes = prefixes.map((prefix) => ({ prefix, bytes: Buffer.from(prefix, "utf8") }));
  const counts = new Map<string, number>(prefixes.map((prefix) => [prefix, 0]));
  for (let n = 0; n < nodeCount; n++) {
    if (nodes[n * NF + F_TYPE] !== STRING_TYPE) {
      continue;
    }
    const idx = nodes[n * NF + F_NAME];
    if (idx >= stringStarts.length) {
      continue;
    }
    const start = stringStarts[idx];
    const end = stringEnds[idx];
    for (const { prefix, bytes } of prefixBytes) {
      if (end - start < bytes.length) {
        continue;
      }
      let match = true;
      for (let b = 0; b < bytes.length; b++) {
        if (buf[start + b] !== bytes[b]) {
          match = false;
          break;
        }
      }
      if (match) {
        counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
      }
    }
  }
  return counts;
}
