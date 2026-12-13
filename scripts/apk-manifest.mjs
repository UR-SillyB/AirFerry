#!/usr/bin/env node
/**
 * Pure-Node Android APK AndroidManifest.xml (AXML) version reader & gate.
 *
 * Extracts `android:versionName` and `android:versionCode` directly from the
 * binary `AndroidManifest.xml` inside an APK ZIP without depending on external
 * `aapt` / `aapt2` binaries. Used by both `scripts/build-all.sh` (before
 * copying an APK into dist/) and `scripts/verify-dist.mjs` (final dist gate)
 * so a stale APK from an older version can NEVER be packaged or released under
 * a new version filename.
 *
 * CLI usage:
 *   node scripts/apk-manifest.mjs read <path-to-apk>
 *   node scripts/apk-manifest.mjs check <path-to-apk> [expectedVersion] [expectedCode]
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { inflateRawSync } from "node:zlib"

const RES_XML_TYPE = 0x0003
const RES_STRING_POOL_TYPE = 0x0001
const RES_XML_RESOURCE_MAP_TYPE = 0x0180
const RES_XML_START_ELEMENT_TYPE = 0x0102
const ATTR_VERSION_CODE = 0x0101021b
const ATTR_VERSION_NAME = 0x0101021c
const TYPE_STRING = 0x03
const TYPE_INT_DEC = 0x10
const TYPE_INT_HEX = 0x11

/** Extract one entry from a standard ZIP/APK buffer (stored or deflate). */
function extractZipEntry(buf, targetName) {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error("ZIP EOCD not found")
  const totalEntries = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64 APKs are not supported")
  }
  let pos = cdOffset
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`corrupt central directory at ${pos}`)
    }
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8")
    pos += 46 + nameLen + extraLen + commentLen
    if (name !== targetName) continue

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`corrupt local header for ${targetName}`)
    }
    const lhNameLen = buf.readUInt16LE(localOffset + 26)
    const lhExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen
    const slice = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) return slice
    if (method === 8) return inflateRawSync(slice)
    throw new Error(`unsupported ZIP compression method ${method} for ${targetName}`)
  }
  throw new Error(`APK missing ${targetName}`)
}

function parseStringPool(buf, off, headerSize, chunkSize) {
  const stringCount = buf.readUInt32LE(off + 8)
  const flags = buf.readUInt32LE(off + 16)
  const stringsStart = buf.readUInt32LE(off + 20)
  const isUtf8 = (flags & 0x100) !== 0
  const base = off + stringsStart
  const end = off + chunkSize
  const out = new Array(stringCount)

  for (let i = 0; i < stringCount; i++) {
    const strOff = base + buf.readUInt32LE(off + headerSize + i * 4)
    if (strOff >= end) {
      out[i] = ""
      continue
    }
    if (isUtf8) {
      let p = strOff
      // Skip UTF-16 character length (1 or 2 bytes)
      p += (buf[p] & 0x80) !== 0 ? 2 : 1
      // Read UTF-8 byte length (1 or 2 bytes)
      let byteLen = buf[p++]
      if ((byteLen & 0x80) !== 0) {
        byteLen = ((byteLen & 0x7f) << 8) | buf[p++]
      }
      out[i] = buf.subarray(p, Math.min(p + byteLen, end)).toString("utf8")
    } else {
      let p = strOff
      let charLen = buf.readUInt16LE(p)
      p += 2
      if ((charLen & 0x8000) !== 0) {
        charLen = ((charLen & 0x7fff) << 16) | buf.readUInt16LE(p)
        p += 2
      }
      out[i] = buf.subarray(p, Math.min(p + charLen * 2, end)).toString("utf16le")
    }
  }
  return out
}

/** Parse binary AndroidManifest.xml buffer and return `{ versionName, versionCode }`. */
export function parseAxmlVersion(axml) {
  if (axml.length < 8 || axml.readUInt16LE(0) !== RES_XML_TYPE) {
    throw new Error("AndroidManifest.xml is not a valid binary AXML document")
  }
  const rootHeaderSize = axml.readUInt16LE(2)
  const totalSize = Math.min(axml.readUInt32LE(4), axml.length)
  let strings = []
  let resIds = []
  let off = rootHeaderSize

  while (off + 8 <= totalSize) {
    const type = axml.readUInt16LE(off)
    const headerSize = axml.readUInt16LE(off + 2)
    const chunkSize = axml.readUInt32LE(off + 4)
    if (chunkSize < 8 || off + chunkSize > totalSize) {
      throw new Error(`corrupt AXML chunk at offset ${off}`)
    }
    if (type === RES_STRING_POOL_TYPE) {
      strings = parseStringPool(axml, off, headerSize, chunkSize)
    } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
      const count = Math.floor((chunkSize - headerSize) / 4)
      resIds = new Array(count)
      for (let i = 0; i < count; i++) {
        resIds[i] = axml.readUInt32LE(off + headerSize + i * 4)
      }
    } else if (type === RES_XML_START_ELEMENT_TYPE) {
      const body = off + headerSize
      const nameIdx = axml.readUInt32LE(body + 4)
      const attrStart = axml.readUInt16LE(body + 8)
      const attrSize = axml.readUInt16LE(body + 10)
      const attrCount = axml.readUInt16LE(body + 12)
      const tagName = strings[nameIdx]
      if (tagName === "manifest") {
        let versionName = null
        let versionCode = null
        for (let i = 0; i < attrCount; i++) {
          const a = body + attrStart + i * attrSize
          if (a + 20 > off + chunkSize) break
          const attrNameIdx = axml.readUInt32LE(a + 4)
          const rawValIdx = axml.readInt32LE(a + 8)
          const valDataType = axml.readUInt8(a + 15)
          const valData = axml.readUInt32LE(a + 16)
          const resId = attrNameIdx < resIds.length ? resIds[attrNameIdx] : 0
          const attrName = strings[attrNameIdx]

          if (resId === ATTR_VERSION_CODE || attrName === "versionCode") {
            if (valDataType === TYPE_INT_DEC || valDataType === TYPE_INT_HEX) {
              versionCode = valData
            } else if (rawValIdx >= 0 && rawValIdx < strings.length) {
              const parsed = Number.parseInt(strings[rawValIdx], 10)
              if (Number.isFinite(parsed)) versionCode = parsed
            }
          } else if (resId === ATTR_VERSION_NAME || attrName === "versionName") {
            if (valDataType === TYPE_STRING && valData < strings.length) {
              versionName = strings[valData]
            } else if (rawValIdx >= 0 && rawValIdx < strings.length) {
              versionName = strings[rawValIdx]
            }
          }
        }
        if (versionName === null || versionCode === null) {
          throw new Error(
            `<manifest> missing version attributes (versionName=${versionName}, versionCode=${versionCode})`
          )
        }
        return { versionName, versionCode }
      }
    }
    off += chunkSize
  }
  throw new Error("AndroidManifest.xml contains no <manifest> element")
}

/** Read `{ versionName, versionCode }` directly from an APK file on disk. */
export function readApkManifestVersion(apkPath) {
  const buf = readFileSync(apkPath)
  const axml = extractZipEntry(buf, "AndroidManifest.xml")
  return parseAxmlVersion(axml)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cmd = process.argv[2]
  const apkPath = process.argv[3]
  if (!cmd || !apkPath) {
    console.error("Usage: node scripts/apk-manifest.mjs <read|check> <apk-path> [expectedVersion] [expectedCode]")
    process.exit(2)
  }
  const info = readApkManifestVersion(apkPath)
  if (cmd === "read") {
    console.log(JSON.stringify(info))
  } else if (cmd === "check") {
    const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
    const versionScript = path.join(scriptsDir, "version.mjs")
    const expectedVersion =
      process.argv[4] ??
      execFileSync(process.execPath, [versionScript, "print"], { encoding: "utf8" }).trim()
    const expectedCode = Number.parseInt(
      process.argv[5] ??
        execFileSync(process.execPath, [versionScript, "print-code"], { encoding: "utf8" }).trim(),
      10
    )
    if (info.versionName !== expectedVersion || info.versionCode !== expectedCode) {
      console.error(
        `✗ APK AndroidManifest.xml 版本不匹配 (${path.basename(apkPath)}): ` +
          `APK 内部为 versionName="${info.versionName}" / versionCode=${info.versionCode}，` +
          `期望 versionName="${expectedVersion}" / versionCode=${expectedCode}——请先重跑 ./scripts/build-all.sh scanner`
      )
      process.exit(1)
    }
    console.log(
      `APK manifest version OK: versionName="${info.versionName}", versionCode=${info.versionCode}`
    )
  } else {
    console.error(`unknown command: ${cmd} (supported: read, check)`)
    process.exit(2)
  }
}
