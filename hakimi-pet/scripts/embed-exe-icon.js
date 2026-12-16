'use strict';

/**
 * 纯离线 Windows EXE 图标嵌入工具（v1.1 · Task 5.3）
 *
 * 零 npm 依赖、零外网下载：解析标准多分辨率 .ico 文件，调用 Windows 原生
 * kernel32.dll（BeginUpdateResourceW / UpdateResourceW / EndUpdateResourceW）
 * 替换目标 exe 的 RT_ICON(3) 与 RT_GROUP_ICON(14) 资源，让资源管理器直接显示新版基米奈图标。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * 解析标准 Windows .ico 缓冲区，返回各尺寸图像条目。
 * @param {Buffer} buf
 * @returns {{ count: number, entries: Array<{ width:number, height:number, colorCount:number, reserved:number, planes:number, bitCount:number, bytesInRes:number, imageOffset:number, data:Buffer }> }}
 */
function parseIcoFile(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6) {
    throw new Error('ICO 文件为空或长度不足');
  }
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count <= 0) {
    throw new Error(`不是合法的 Windows ICO 文件头（reserved=${reserved}, type=${type}, count=${count}）`);
  }
  const dirEnd = 6 + count * 16;
  if (buf.length < dirEnd) {
    throw new Error('ICO 目录区截断');
  }
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16;
    const width = buf.readUInt8(off);
    const height = buf.readUInt8(off + 1);
    const colorCount = buf.readUInt8(off + 2);
    const entryReserved = buf.readUInt8(off + 3);
    const planes = buf.readUInt16LE(off + 4) || 1;
    const bitCount = buf.readUInt16LE(off + 6) || 32;
    const bytesInRes = buf.readUInt32LE(off + 8);
    const imageOffset = buf.readUInt32LE(off + 12);
    if (bytesInRes === 0 || imageOffset + bytesInRes > buf.length) {
      throw new Error(`ICO 第 ${i + 1} 帧图像偏移越界`);
    }
    const data = buf.subarray(imageOffset, imageOffset + bytesInRes);
    entries.push({
      width,
      height,
      colorCount,
      reserved: entryReserved,
      planes,
      bitCount,
      bytesInRes,
      imageOffset,
      data,
    });
  }
  return { count, entries };
}

/**
 * 根据 ICO 条目构造 PE 资源所需的 GRPICONDIR + GRPICONDIRENTRY 字节块。
 * 每个 GRPICONDIRENTRY 为 14 字节（最后 2 字节为 RT_ICON 的资源 ID）。
 */
function buildGroupIconResource(entries, startIconId = 1) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ICO 条目为空，无法构造 RT_GROUP_ICON');
  }
  const out = Buffer.alloc(6 + entries.length * 14);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(entries.length, 4);
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const off = 6 + i * 14;
    out.writeUInt8(e.width & 0xff, off);
    out.writeUInt8(e.height & 0xff, off + 1);
    out.writeUInt8(e.colorCount & 0xff, off + 2);
    out.writeUInt8(0, off + 3);
    out.writeUInt16LE(e.planes || 1, off + 4);
    out.writeUInt16LE(e.bitCount || 32, off + 6);
    out.writeUInt32LE(e.bytesInRes, off + 8);
    out.writeUInt16LE(startIconId + i, off + 12);
  }
  return out;
}

/**
 * 提取 ICO 中用于校验的 PNG 帧特征片段（优先 256x256 的 PNG 帧，否则取最大帧）。
 */
function getIcoSignatureSlice(icoPath) {
  const buf = fs.readFileSync(icoPath);
  const { entries } = parseIcoFile(buf);
  const pngEntry =
    entries.find((e) => e.width === 0 && e.height === 0 && e.data.length >= 64) ||
    entries.slice().sort((a, b) => b.bytesInRes - a.bytesInRes)[0];
  return pngEntry.data.subarray(0, Math.min(64, pngEntry.data.length));
}

function isWindowsPeExe(exePath) {
  try {
    const st = fs.statSync(exePath);
    if (!st.isFile() || st.size < 65536) return false;
    const fd = fs.openSync(exePath, 'r');
    try {
      const hdr = Buffer.alloc(2);
      fs.readSync(fd, hdr, 0, 2, 0);
      return hdr[0] === 0x4d && hdr[1] === 0x5a; // 'MZ'
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return false;
  }
}

/**
 * 调用 Windows 原生 kernel32.dll 把 icoPath 嵌入 exePath 的主图标资源（Group ID = 1）。
 */
function embedExeIcon(exePath, icoPath) {
  const absExe = path.resolve(exePath);
  const absIco = path.resolve(icoPath);
  if (!fs.existsSync(absExe)) throw new Error(`目标 exe 不存在：${absExe}`);
  if (!fs.existsSync(absIco)) throw new Error(`图标 ico 不存在：${absIco}`);

  const icoBuf = fs.readFileSync(absIco);
  const parsed = parseIcoFile(icoBuf);
  // 校验字节块可正常构造
  buildGroupIconResource(parsed.entries, 1);

  const psScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$exePath = $env:HAKIMI_EXE_PATH
$icoPath = $env:HAKIMI_ICO_PATH

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class HakimiIconUpdater {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr BeginUpdateResourceW(string pFileName, bool bDeleteExistingResources);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool UpdateResourceW(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool EndUpdateResourceW(IntPtr hUpdate, bool fDiscard);

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern void SHChangeNotify(uint wEventId, uint uFlags, string dwItem1, string dwItem2);

  public static void Embed(string exePath, string icoPath) {
    byte[] ico = File.ReadAllBytes(icoPath);
    if (ico.Length < 6) throw new Exception("ICO too small");
    ushort count = BitConverter.ToUInt16(ico, 4);
    if (count == 0) throw new Exception("ICO has 0 images");

    IntPtr hUpdate = BeginUpdateResourceW(exePath, false);
    if (hUpdate == IntPtr.Zero) throw new Exception("BeginUpdateResourceW failed: " + Marshal.GetLastWin32Error());

    bool committed = false;
    try {
      const ushort LANG_EN_US = 1033;
      IntPtr RT_ICON = new IntPtr(3);
      IntPtr RT_GROUP_ICON = new IntPtr(14);

      byte[] grp = new byte[6 + count * 14];
      grp[0] = 0; grp[1] = 0;
      grp[2] = 1; grp[3] = 0;
      BitConverter.GetBytes(count).CopyTo(grp, 4);

      for (int i = 0; i < count; i++) {
        int dirOff = 6 + i * 16;
        byte w = ico[dirOff];
        byte h = ico[dirOff + 1];
        byte cc = ico[dirOff + 2];
        ushort planes = BitConverter.ToUInt16(ico, dirOff + 4);
        if (planes == 0) planes = 1;
        ushort bitCount = BitConverter.ToUInt16(ico, dirOff + 6);
        if (bitCount == 0) bitCount = 32;
        uint bytesInRes = BitConverter.ToUInt32(ico, dirOff + 8);
        uint imgOff = BitConverter.ToUInt32(ico, dirOff + 12);

        byte[] imgData = new byte[(int)bytesInRes];
        Array.Copy(ico, (int)imgOff, imgData, 0, (int)bytesInRes);

        ushort iconId = (ushort)(i + 1);
        if (!UpdateResourceW(hUpdate, RT_ICON, new IntPtr(iconId), LANG_EN_US, imgData, bytesInRes)) {
          throw new Exception("UpdateResourceW RT_ICON failed: " + Marshal.GetLastWin32Error());
        }

        int gOff = 6 + i * 14;
        grp[gOff] = w;
        grp[gOff + 1] = h;
        grp[gOff + 2] = cc;
        grp[gOff + 3] = 0;
        BitConverter.GetBytes(planes).CopyTo(grp, gOff + 4);
        BitConverter.GetBytes(bitCount).CopyTo(grp, gOff + 6);
        BitConverter.GetBytes(bytesInRes).CopyTo(grp, gOff + 8);
        BitConverter.GetBytes(iconId).CopyTo(grp, gOff + 12);
      }

      if (!UpdateResourceW(hUpdate, RT_GROUP_ICON, new IntPtr(1), LANG_EN_US, grp, (uint)grp.Length)) {
        throw new Exception("UpdateResourceW RT_GROUP_ICON failed: " + Marshal.GetLastWin32Error());
      }

      if (!EndUpdateResourceW(hUpdate, false)) {
        throw new Exception("EndUpdateResourceW failed: " + Marshal.GetLastWin32Error());
      }
      committed = true;
      // 通知 Windows 资源管理器立即刷新该 exe 与系统图标缓存
      try {
        SHChangeNotify(0x00002000, 0x0005, exePath, null); // SHCNE_UPDATEITEM | SHCNF_PATHW
        SHChangeNotify(0x08000000, 0x0000, null, null);    // SHCNE_ASSOCCHANGED
      } catch {}
    } finally {
      if (!committed) EndUpdateResourceW(hUpdate, true);
    }
  }
}
"@

[HakimiIconUpdater]::Embed($exePath, $icoPath)
`;

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, HAKIMI_EXE_PATH: absExe, HAKIMI_ICO_PATH: absIco },
      timeout: 60 * 1000,
    }
  );
  if (res.error) throw new Error(`嵌入 exe 图标失败：${res.error.message}`);
  if (res.status !== 0) {
    const detail = `${(res.stderr || '').trim()} ${(res.stdout || '').trim()}`.trim().slice(0, 400);
    throw new Error(`嵌入 exe 图标失败（退出码 ${res.status}）：${detail}`);
  }
  return { ok: true, count: parsed.count, exePath: absExe, icoPath: absIco };
}

module.exports = {
  parseIcoFile,
  buildGroupIconResource,
  getIcoSignatureSlice,
  isWindowsPeExe,
  embedExeIcon,
};
