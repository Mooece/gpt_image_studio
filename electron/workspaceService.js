const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.ts',
  '.jsx',
  '.tsx',
  '.py',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.go',
  '.rs',
  '.sh',
  '.bat',
  '.ps1',
  '.sql',
  '.log',
  '.srt',
  '.vtt',
  '.lrc',
  '.env'
]);
const DOC_EXTS = new Set(['.docx', '.pdf']);
const ALLOWED_DOT_DIRS = new Set(['.agent', '.agents', '.claude', '.codex', '.cursor']);
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.cache',
  '$RECYCLE.BIN',
  'System Volume Information'
]);

const MAX_READ_CHARS = 24000;
const MAX_SEARCH_FILE_BYTES = 10 * 1024 * 1024;

function normalizeForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideDir(targetRealPath, rootRealPath) {
  if (!targetRealPath || !rootRealPath) return false;
  const targetNorm = normalizeForCompare(targetRealPath);
  const rootNorm = normalizeForCompare(rootRealPath);
  const rel = path.relative(rootNorm, targetNorm);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return null;
  }
}

function getMimeByExt(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.png') return 'image/png';
  if (ext === '.json') return 'application/json';
  if (ext === '.md' || ext === '.markdown') return 'text/markdown';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.pdf') return 'application/pdf';
  return 'text/plain';
}

function classifyExtension(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === '.json' || ext === '.jsonl') return 'worldbook';
  if (TEXT_EXTS.has(ext) || DOC_EXTS.has(ext)) return 'document';
  return 'other';
}

function decodeTextBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';

  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  // UTF-16BE BOM -> byte-swap copy and decode as utf16le
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    body.swap16();
    return body.toString('utf16le');
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch (_) {
      return buf.toString('utf8');
    }
  }
}

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    });
}

function extractZipEntry(buf, targetNamesSet) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return {};
  const results = {};

  // Locate End of Central Directory (PK\x05\x06) searching backwards
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset !== -1) {
    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    let ptr = cdOffset;
    for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx++) {
      if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
      const compression = buf.readUInt16LE(ptr + 10);
      const compressedSize = buf.readUInt32LE(ptr + 20);
      const nameLen = buf.readUInt16LE(ptr + 28);
      const extraLen = buf.readUInt16LE(ptr + 30);
      const commentLen = buf.readUInt16LE(ptr + 32);
      const localHeaderOffset = buf.readUInt32LE(ptr + 42);
      const entryName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
      ptr += 46 + nameLen + extraLen + commentLen;

      if (!targetNamesSet.has(entryName)) continue;
      if (localHeaderOffset + 30 > buf.length) continue;
      if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

      const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > buf.length) continue;
      const payload = buf.subarray(dataStart, dataEnd);

      if (compression === 0) {
        results[entryName] = payload;
      } else if (compression === 8) {
        try {
          results[entryName] = zlib.inflateRawSync(payload);
        } catch (_) {}
      }
    }
    if (Object.keys(results).length > 0) return results;
  }

  // Fallback scan of Local File Headers when EOCD is truncated or uses data descriptor
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) {
      offset++;
      continue;
    }
    const compression = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const entryName = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    if (compressedSize > 0 && dataStart + compressedSize <= buf.length) {
      if (targetNamesSet.has(entryName)) {
        const payload = buf.subarray(dataStart, dataStart + compressedSize);
        if (compression === 0) results[entryName] = payload;
        else if (compression === 8) {
          try {
            results[entryName] = zlib.inflateRawSync(payload);
          } catch (_) {}
        }
      }
      offset = dataStart + compressedSize;
    } else {
      offset = dataStart;
    }
  }
  return results;
}

function docxXmlToPlainText(xmlStr) {
  if (!xmlStr) return '';
  const withBreaks = xmlStr
    .replace(/<w:tab\b[^>]*\/>/gi, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/gi, '\n')
    .replace(/<\/w:p>/gi, '\n')
    .replace(/<\/w:tr>/gi, '\n')
    .replace(/<\/w:tc>/gi, '\t');
  const stripped = withBreaks.replace(/<[^>]+>/g, '');
  return decodeXmlEntities(stripped)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractDocxText(filePath) {
  const buf = fs.readFileSync(filePath);
  const extracted = extractZipEntry(buf, new Set(['word/document.xml', 'word/footnotes.xml']));
  const docBuf = extracted['word/document.xml'];
  if (!docBuf) {
    throw new Error('未能从 DOCX 文件中解析出 word/document.xml 正文内容');
  }
  const parts = [docxXmlToPlainText(docBuf.toString('utf8'))];
  if (extracted['word/footnotes.xml']) {
    const fnText = docxXmlToPlainText(extracted['word/footnotes.xml'].toString('utf8'));
    if (fnText) parts.push('\n--- 脚注 ---\n' + fnText);
  }
  return parts.filter(Boolean).join('\n');
}

function unescapePdfStringLiteral(raw) {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function extractReadableTextFromPdfStream(streamStr) {
  const out = [];
  // Match (...) Tj
  const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m;
  while ((m = tjRegex.exec(streamStr)) !== null) {
    out.push(unescapePdfStringLiteral(m[1]));
  }
  // Match [...] TJ
  const tjArrRegex = /\[(.*?)\]\s*TJ/gs;
  while ((m = tjArrRegex.exec(streamStr)) !== null) {
    const inner = m[1];
    const strPartRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let p;
    let line = '';
    while ((p = strPartRegex.exec(inner)) !== null) {
      line += unescapePdfStringLiteral(p[1]);
    }
    if (line.trim()) out.push(line);
  }
  return out.join('\n');
}

function extractPdfTextBestEffort(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size > 12 * 1024 * 1024) {
    return '[该 PDF 超过 12MB 上限，建议拆分为 .txt/.md/.docx 后上传]';
  }
  const buf = fs.readFileSync(filePath);
  const rawLatin = buf.toString('latin1');
  const chunks = [];

  // Scan PDF stream ... endstream blocks
  const streamRegex = /stream\r?\n([\s\S]*?)endstream/g;
  let match;
  while ((match = streamRegex.exec(rawLatin)) !== null) {
    const headerSlice = rawLatin.slice(Math.max(0, match.index - 220), match.index);
    const streamBytes = Buffer.from(match[1], 'latin1');
    let decodedText = '';
    if (/\/FlateDecode/i.test(headerSlice)) {
      try {
        decodedText = zlib.inflateSync(streamBytes).toString('utf8');
      } catch (_) {
        try {
          decodedText = zlib.inflateRawSync(streamBytes).toString('utf8');
        } catch (_) {}
      }
    } else {
      decodedText = streamBytes.toString('utf8');
    }
    if (decodedText && (decodedText.includes('Tj') || decodedText.includes('TJ'))) {
      const extracted = extractReadableTextFromPdfStream(decodedText);
      if (extracted.trim()) chunks.push(extracted.trim());
    }
  }

  const joined = chunks.join('\n').replace(/[^\S\n]{2,}/g, ' ').trim();
  // Heuristic check if extracted text has meaningful CJK or ASCII letters
  const meaningfulChars = (joined.match(/[\u4e00-\u9fffA-Za-z0-9]/g) || []).length;
  if (meaningfulChars < 24) {
    return (
      (joined ? joined + '\n\n' : '') +
      '[该 PDF 可能为扫描图片或字体映射加密格式，仅提取出少量纯文本，建议导出为 .txt/.md/.docx 或截图后上传]'
    );
  }
  return joined;
}

function parsePngCharaTextChunks(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buf.length) break;

    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const chunkData = buf.subarray(dataStart, dataEnd);
      const nullIdx = chunkData.indexOf(0);
      if (nullIdx > 0) {
        const keyword = chunkData.subarray(0, nullIdx).toString('latin1').trim();
        if (keyword === 'chara' || keyword === 'ccv3') {
          let rawPayload = '';
          if (type === 'tEXt') {
            rawPayload = chunkData.subarray(nullIdx + 1).toString('utf8').trim();
          } else if (type === 'zTXt') {
            const compressed = chunkData.subarray(nullIdx + 2);
            try {
              rawPayload = zlib.inflateSync(compressed).toString('utf8').trim();
            } catch (_) {}
          } else if (type === 'iTXt') {
            // keyword \0 compFlag(1) compMethod(1) langTag \0 transKey \0 text
            const compFlag = chunkData[nullIdx + 1] || 0;
            let pos = nullIdx + 3;
            const langEnd = chunkData.indexOf(0, pos);
            if (langEnd !== -1) {
              pos = langEnd + 1;
              const transEnd = chunkData.indexOf(0, pos);
              if (transEnd !== -1) {
                const body = chunkData.subarray(transEnd + 1);
                if (compFlag === 1) {
                  try {
                    rawPayload = zlib.inflateSync(body).toString('utf8').trim();
                  } catch (_) {}
                } else {
                  rawPayload = body.toString('utf8').trim();
                }
              }
            }
          }

          if (rawPayload) {
            try {
              const jsonText = rawPayload.startsWith('{')
                ? rawPayload
                : Buffer.from(rawPayload, 'base64').toString('utf8');
              const parsed = JSON.parse(jsonText);
              const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
              return {
                spec: parsed?.spec || 'chara_card',
                name: data.name || '',
                description: data.description || '',
                personality: data.personality || '',
                scenario: data.scenario || '',
                first_mes: data.first_mes || '',
                mes_example: data.mes_example || '',
                creator_notes: data.creator_notes || '',
                tags: Array.isArray(data.tags) ? data.tags : [],
                character_book: data.character_book || parsed.character_book || null
              };
            } catch (_) {}
          }
        }
      }
    }

    if (type === 'IEND') break;
    offset = dataEnd + 4; // skip 4-byte CRC
  }
  return null;
}

function extractPngCharaChunk(filePath) {
  try {
    if (path.extname(filePath || '').toLowerCase() !== '.png') return null;
    const buf = fs.readFileSync(filePath);
    return parsePngCharaTextChunks(buf);
  } catch (_) {
    return null;
  }
}

function normalizeWorldbookEntry(rawEntry, fallbackIndex) {
  if (!rawEntry || typeof rawEntry !== 'object') return null;
  const keys = []
    .concat(Array.isArray(rawEntry.key) ? rawEntry.key : rawEntry.key ? [rawEntry.key] : [])
    .concat(Array.isArray(rawEntry.keys) ? rawEntry.keys : rawEntry.keys ? [rawEntry.keys] : [])
    .concat(
      Array.isArray(rawEntry.keysecondary)
        ? rawEntry.keysecondary
        : rawEntry.keysecondary
          ? [rawEntry.keysecondary]
          : []
    )
    .concat(Array.isArray(rawEntry.keywords) ? rawEntry.keywords : [])
    .map((k) => String(k || '').trim())
    .filter(Boolean);

  const title =
    String(
      rawEntry.comment ||
        rawEntry.title ||
        rawEntry.name ||
        (keys.length > 0 ? keys[0] : '') ||
        `条目 #${fallbackIndex}`
    ).trim();

  const content = String(
    rawEntry.content ?? rawEntry.description ?? rawEntry.text ?? rawEntry.value ?? ''
  ).trim();

  const enabled =
    rawEntry.disable === true || rawEntry.disabled === true || rawEntry.enabled === false
      ? false
      : true;

  return {
    index: Number.isFinite(Number(rawEntry.uid)) ? Number(rawEntry.uid) : fallbackIndex,
    title,
    keys: [...new Set(keys)],
    enabled,
    content
  };
}

function parseWorldbookJson(rawObjOrText) {
  let obj = rawObjOrText;
  if (typeof rawObjOrText === 'string') {
    try {
      obj = JSON.parse(rawObjOrText);
    } catch (_) {
      return { isWorldbook: false };
    }
  }
  if (!obj || typeof obj !== 'object') return { isWorldbook: false };

  let rawEntries = null;
  let title = '';
  let characterSummary = '';

  const charNode = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data) ? obj.data : obj;
  if (charNode.character_book?.entries) {
    rawEntries = charNode.character_book.entries;
    title = charNode.character_book.name || charNode.name || '角色卡与世界书';
    const parts = [];
    if (charNode.name) parts.push(`角色名称: ${charNode.name}`);
    if (charNode.description) parts.push(`角色设定:\n${charNode.description}`);
    if (charNode.personality) parts.push(`性格特征:\n${charNode.personality}`);
    if (charNode.scenario) parts.push(`场景背景:\n${charNode.scenario}`);
    if (charNode.first_mes) parts.push(`开场白:\n${charNode.first_mes}`);
    characterSummary = parts.join('\n\n');
  } else if (obj.entries && (Array.isArray(obj.entries) || typeof obj.entries === 'object')) {
    rawEntries = obj.entries;
    title = obj.name || obj.title || '世界书 (Worldbook)';
  } else if (Array.isArray(obj) && obj.length > 0) {
    const validHits = obj.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        ('content' in item || 'description' in item || 'text' in item) &&
        ('name' in item || 'title' in item || 'comment' in item || 'key' in item || 'keys' in item)
    );
    if (validHits.length / obj.length >= 0.5) {
      rawEntries = obj;
      title = '世界书条目集';
    }
  }

  // Handle character card even if character_book has 0 entries
  if (!rawEntries && (charNode.description || charNode.personality || charNode.scenario) && charNode.name) {
    rawEntries = [];
    title = `角色卡: ${charNode.name}`;
    const parts = [`角色名称: ${charNode.name}`];
    if (charNode.description) parts.push(`角色设定:\n${charNode.description}`);
    if (charNode.personality) parts.push(`性格特征:\n${charNode.personality}`);
    if (charNode.scenario) parts.push(`场景背景:\n${charNode.scenario}`);
    if (charNode.first_mes) parts.push(`开场白:\n${charNode.first_mes}`);
    characterSummary = parts.join('\n\n');
  }

  if (!rawEntries && !characterSummary) {
    return { isWorldbook: false };
  }

  const list = Array.isArray(rawEntries)
    ? rawEntries
    : rawEntries && typeof rawEntries === 'object'
      ? Object.values(rawEntries)
      : [];

  const entries = list
    .map((item, idx) => normalizeWorldbookEntry(item, idx))
    .filter((e) => e && (e.content || e.title));

  return {
    isWorldbook: true,
    title,
    characterSummary,
    entries
  };
}

function formatWorldbookEntriesBlock(entries) {
  return entries
    .map((e) => {
      const keyStr = e.keys.length ? ` | 关键词: ${e.keys.join(', ')}` : '';
      const statusStr = e.enabled ? '' : ' [已禁用]';
      return `### #${e.index} ${e.title}${statusStr}${keyStr}\n${e.content || '(无正文)'}`;
    })
    .join('\n\n---\n\n');
}

function getElectronNativeImage() {
  try {
    const el = require('electron');
    return el?.nativeImage || null;
  } catch (_) {
    return null;
  }
}

function inspectFileMetadata(filePath, displayName = '') {
  const name = displayName || path.basename(filePath);
  const ext = path.extname(filePath || '').toLowerCase();
  const stat = fs.statSync(filePath);
  const kind = classifyExtension(filePath);
  const meta = {
    name,
    filePath,
    ext,
    kind,
    sizeBytes: stat.size,
    mimeType: getMimeByExt(filePath)
  };

  if (kind === 'image') {
    const ni = getElectronNativeImage();
    if (ni) {
      try {
        const img = ni.createFromPath(filePath);
        if (!img.isEmpty()) {
          const sz = img.getSize();
          meta.width = sz.width;
          meta.height = sz.height;
        }
      } catch (_) {}
    }
    const chara = extractPngCharaChunk(filePath);
    if (chara) {
      meta.hasEmbeddedChara = true;
      meta.charaName = chara.name || '';
      const wb = parseWorldbookJson({ data: chara });
      meta.entryCount = wb.entries?.length || 0;
      meta.preview = `PNG角色卡: ${chara.name || name}${
        meta.entryCount ? ` (含 ${meta.entryCount} 条内嵌世界书)` : ''
      }`;
    }
    return meta;
  }

  if (ext === '.docx') {
    try {
      const text = extractDocxText(filePath);
      meta.charCount = text.length;
      meta.lineCount = text ? text.split('\n').length : 0;
      meta.preview = text.slice(0, 140).replace(/\s+/g, ' ');
    } catch (_) {}
    return meta;
  }

  if (ext === '.pdf') {
    try {
      const text = extractPdfTextBestEffort(filePath);
      meta.charCount = text.length;
      meta.lineCount = text ? text.split('\n').length : 0;
      meta.preview = text.slice(0, 140).replace(/\s+/g, ' ');
    } catch (_) {}
    return meta;
  }

  if (stat.size <= MAX_SEARCH_FILE_BYTES) {
    try {
      const text = decodeTextBuffer(fs.readFileSync(filePath));
      meta.charCount = text.length;
      meta.lineCount = text ? text.split(/\r?\n/).length : 0;
      if (ext === '.json') {
        const wb = parseWorldbookJson(text);
        if (wb.isWorldbook) {
          meta.kind = 'worldbook';
          meta.entryCount = wb.entries.length;
          meta.worldbookTitle = wb.title;
          meta.preview = `${wb.title} · ${wb.entries.length} 条设定条目`;
          return meta;
        }
      }
      meta.preview = text.slice(0, 140).replace(/\s+/g, ' ');
    } catch (_) {}
  }

  return meta;
}

function loadImageForVision(filePath, maxEdge = 1024) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`图片文件不存在: ${filePath}`);
  }
  const ni = getElectronNativeImage();
  if (ni) {
    try {
      const img = ni.createFromPath(filePath);
      if (!img.isEmpty()) {
        const orig = img.getSize();
        let target = img;
        if (Math.max(orig.width, orig.height) > maxEdge) {
          if (orig.width >= orig.height) {
            target = img.resize({ width: maxEdge, quality: 'good' });
          } else {
            target = img.resize({ height: maxEdge, quality: 'good' });
          }
        }
        const resized = target.getSize();
        const ext = path.extname(filePath).toLowerCase();
        let outBuf = ext === '.png' ? target.toPNG() : target.toJPEG(85);
        let mime = ext === '.png' ? 'image/png' : 'image/jpeg';
        if (outBuf.length > 2.5 * 1024 * 1024 && ext === '.png') {
          outBuf = target.toJPEG(85);
          mime = 'image/jpeg';
        }
        return {
          dataUrl: `data:${mime};base64,${outBuf.toString('base64')}`,
          width: orig.width,
          height: orig.height,
          resizedWidth: resized.width,
          resizedHeight: resized.height,
          byteLength: outBuf.length
        };
      }
    } catch (_) {}
  }

  const raw = fs.readFileSync(filePath);
  if (raw.length > 8 * 1024 * 1024) {
    throw new Error('图片超过 8MB 预览限制');
  }
  const mime = getMimeByExt(filePath);
  return {
    dataUrl: `data:${mime};base64,${raw.toString('base64')}`,
    width: null,
    height: null,
    resizedWidth: null,
    resizedHeight: null,
    byteLength: raw.length
  };
}

function buildAuthorizedRoots({ session, storage }) {
  const roots = [];
  const usedAliases = new Set(['uploads', 'generated']);

  const sessionUploadDir = path.join(storage.chatUploadsDir, session.id || 'default');
  if (fs.existsSync(sessionUploadDir)) {
    const real = safeRealpath(sessionUploadDir);
    if (real) roots.push({ alias: 'uploads', dirPath: sessionUploadDir, realPath: real, kind: 'uploads' });
  }
  const rootUploadReal = safeRealpath(storage.chatUploadsDir);
  if (rootUploadReal) {
    roots.push({
      alias: 'uploads_root',
      dirPath: storage.chatUploadsDir,
      realPath: rootUploadReal,
      kind: 'uploads'
    });
  }

  const wsDirs = Array.isArray(session.workspaceDirs) ? session.workspaceDirs : [];
  const workspaceRoots = [];
  wsDirs.forEach((rawDir, idx) => {
    const real = safeRealpath(rawDir);
    if (!real) return;
    let stat;
    try {
      stat = fs.statSync(real);
    } catch (_) {
      return;
    }
    if (!stat.isDirectory()) return;

    const baseName = path.basename(rawDir) || `workspace_${idx + 1}`;
    let alias = baseName;
    let suffix = 2;
    while (usedAliases.has(alias.toLowerCase())) {
      alias = `${baseName}_${suffix++}`;
    }
    usedAliases.add(alias.toLowerCase());

    const wsRoot = {
      alias,
      shortAlias: wsDirs.length === 1 ? 'workspace' : `ws${idx + 1}`,
      dirPath: path.resolve(rawDir),
      realPath: real,
      kind: 'workspace'
    };
    roots.push(wsRoot);
    workspaceRoots.push(wsRoot);
  });

  // Authorize session redirected gallery output directory if set
  if (session.outputDirOverride && fs.existsSync(session.outputDirOverride)) {
    const outReal = safeRealpath(session.outputDirOverride);
    if (outReal && !roots.some((r) => isPathInsideDir(outReal, r.realPath))) {
      roots.push({
        alias: 'session_gallery',
        dirPath: path.resolve(session.outputDirOverride),
        realPath: outReal,
        kind: 'output'
      });
    }
  }

  // Authorize imported skill directories (read-only) so Agent can read sibling reference docs
  const extraSkillDirs = [
    ...(Array.isArray(session.skillDirs) ? session.skillDirs : []),
    ...(Array.isArray(storage.getConfig?.()?.skillDirs) ? storage.getConfig().skillDirs : [])
  ];
  extraSkillDirs.forEach((sDir, idx) => {
    const sReal = safeRealpath(sDir);
    if (!sReal) return;
    try {
      if (!fs.statSync(sReal).isDirectory()) return;
    } catch (_) {
      return;
    }
    if (!roots.some((r) => isPathInsideDir(sReal, r.realPath))) {
      roots.push({
        alias: `skills_${idx + 1}`,
        dirPath: path.resolve(sDir),
        realPath: sReal,
        kind: 'skills'
      });
    }
  });

  // Collect generated images from session messages
  const generatedMap = new Map();
  const generatedList = [];
  let genIdx = 1;
  for (const m of session.messages || []) {
    if (m.role === 'assistant' && Array.isArray(m.images)) {
      for (const im of m.images) {
        if (im.filePath && fs.existsSync(im.filePath)) {
          const real = safeRealpath(im.filePath);
          if (!real) continue;
          const base = path.basename(im.filePath);
          const vPath = `generated/${base}`;
          const rec = {
            index: genIdx++,
            virtualPath: vPath,
            fileName: base,
            filePath: im.filePath,
            realPath: real,
            recordId: im.recordId || '',
            prompt: im.genPrompt || ''
          };
          generatedMap.set(vPath.toLowerCase(), rec);
          generatedMap.set(base.toLowerCase(), rec);
          generatedList.push(rec);
        }
      }
    }
  }

  // Explicit uploaded files recorded in session
  const uploadedMap = new Map();
  for (const f of session.uploadedFiles || []) {
    if (f.filePath && fs.existsSync(f.filePath)) {
      const real = safeRealpath(f.filePath);
      if (!real) continue;
      const base = path.basename(f.filePath);
      const display = f.name || base;
      const vPath = `uploads/${base}`;
      const entry = { ...f, realPath: real, virtualPath: vPath };
      uploadedMap.set(vPath.toLowerCase(), entry);
      uploadedMap.set(base.toLowerCase(), entry);
      uploadedMap.set(display.toLowerCase(), entry);
    }
  }

  return {
    roots,
    workspaceRoots,
    generatedList,
    generatedMap,
    uploadedMap
  };
}

function getVirtualPathForRealPath(realPath, authCtx) {
  for (const g of authCtx.generatedList) {
    if (normalizeForCompare(g.realPath) === normalizeForCompare(realPath)) {
      return g.virtualPath;
    }
  }
  for (const root of authCtx.roots) {
    if (isPathInsideDir(realPath, root.realPath)) {
      const rel = path.relative(root.realPath, realPath).replace(/\\/g, '/');
      if (root.kind === 'uploads') {
        return rel ? `uploads/${rel}` : 'uploads';
      }
      return rel ? `${root.alias}/${rel}` : root.alias;
    }
  }
  return path.basename(realPath);
}

function resolveAuthorizedPath(inputPath, { session, storage }, options = {}) {
  const authCtx = buildAuthorizedRoots({ session, storage });
  let clean = String(inputPath || '').trim().replace(/^@+/, '').replace(/^["']|["']$/g, '');
  if (!clean) {
    throw new Error('路径不能为空');
  }

  const normSlash = clean.replace(/\\/g, '/').replace(/^\.\//, '');
  const lower = normSlash.toLowerCase();

  // 1. Direct match in session generated images or uploaded files
  if (lower.startsWith('generated/')) {
    const hit = authCtx.generatedMap.get(lower) || authCtx.generatedMap.get(path.basename(lower));
    if (hit) {
      return {
        realPath: hit.realPath,
        virtualPath: hit.virtualPath,
        rootAlias: 'generated',
        kind: classifyExtension(hit.realPath)
      };
    }
  }

  if (lower.startsWith('uploads/')) {
    const hit = authCtx.uploadedMap.get(lower) || authCtx.uploadedMap.get(path.basename(lower));
    if (hit) {
      return {
        realPath: hit.realPath,
        virtualPath: hit.virtualPath,
        rootAlias: 'uploads',
        kind: classifyExtension(hit.realPath)
      };
    }
    const sub = normSlash.slice('uploads/'.length);
    for (const r of authCtx.roots.filter((x) => x.kind === 'uploads')) {
      const candidate = safeRealpath(path.join(r.realPath, sub));
      if (candidate && isPathInsideDir(candidate, r.realPath)) {
        return {
          realPath: candidate,
          virtualPath: `uploads/${sub}`,
          rootAlias: 'uploads',
          kind: fs.statSync(candidate).isDirectory() ? 'dir' : classifyExtension(candidate)
        };
      }
    }
  }

  // 2. Match workspace aliases (<alias>/... or workspace/... or ws1/...)
  for (const ws of authCtx.workspaceRoots) {
    for (const aliasCandidate of [ws.alias, ws.shortAlias]) {
      const aliasLower = aliasCandidate.toLowerCase();
      if (lower === aliasLower) {
        return { realPath: ws.realPath, virtualPath: ws.alias, rootAlias: ws.alias, kind: 'dir' };
      }
      if (lower.startsWith(`${aliasLower}/`)) {
        const sub = normSlash.slice(aliasCandidate.length + 1);
        const candidate = safeRealpath(path.join(ws.realPath, sub));
        if (!candidate || !isPathInsideDir(candidate, ws.realPath)) {
          throw new Error(`权限拒绝或路径越界: ${inputPath}`);
        }
        return {
          realPath: candidate,
          virtualPath: `${ws.alias}/${sub}`,
          rootAlias: ws.alias,
          kind: fs.statSync(candidate).isDirectory() ? 'dir' : classifyExtension(candidate)
        };
      }
    }
  }

  // 3. Bare filename match against uploadedFiles & generatedList
  if (!normSlash.includes('/')) {
    const upHit = authCtx.uploadedMap.get(lower);
    if (upHit) {
      return {
        realPath: upHit.realPath,
        virtualPath: upHit.virtualPath,
        rootAlias: 'uploads',
        kind: classifyExtension(upHit.realPath)
      };
    }
    const genHit = authCtx.generatedMap.get(lower);
    if (genHit) {
      return {
        realPath: genHit.realPath,
        virtualPath: genHit.virtualPath,
        rootAlias: 'generated',
        kind: classifyExtension(genHit.realPath)
      };
    }
  }

  // 4. Relative path against mounted workspace directories
  if (!path.isAbsolute(clean)) {
    for (const ws of authCtx.workspaceRoots) {
      const candidate = safeRealpath(path.join(ws.realPath, clean));
      if (candidate && isPathInsideDir(candidate, ws.realPath)) {
        return {
          realPath: candidate,
          virtualPath: getVirtualPathForRealPath(candidate, authCtx),
          rootAlias: ws.alias,
          kind: fs.statSync(candidate).isDirectory() ? 'dir' : classifyExtension(candidate)
        };
      }
    }
  }

  // 5. Absolute path strictly verified against authorized roots OR explicitly registered session files
  if (path.isAbsolute(clean)) {
    const real = safeRealpath(clean);
    if (!real) {
      throw new Error(`路径不存在: ${inputPath}`);
    }
    for (const r of authCtx.roots) {
      if (isPathInsideDir(real, r.realPath)) {
        return {
          realPath: real,
          virtualPath: getVirtualPathForRealPath(real, authCtx),
          rootAlias: r.alias,
          kind: fs.statSync(real).isDirectory() ? 'dir' : classifyExtension(real)
        };
      }
    }
    const normReal = normalizeForCompare(real);
    for (const g of authCtx.generatedList) {
      if (normalizeForCompare(g.realPath) === normReal) {
        return {
          realPath: real,
          virtualPath: g.virtualPath,
          rootAlias: 'generated',
          kind: classifyExtension(real)
        };
      }
    }
    for (const u of authCtx.uploadedMap.values()) {
      if (normalizeForCompare(u.realPath) === normReal) {
        return {
          realPath: real,
          virtualPath: u.virtualPath,
          rootAlias: 'uploads',
          kind: classifyExtension(real)
        };
      }
    }
    if (!options.allowOutputDirFallback) {
      throw new Error(`安全限制：路径 "${inputPath}" 不在已授权的本机工作区目录或会话上传文件内`);
    }
  }

  throw new Error(`未找到或无权访问路径 "${inputPath}"。请使用 list_files 查看可用文件列表。`);
}

function walkDirectoryEntries(rootReal, virtualPrefix, maxDepth, filterExtSet, outEntries, limit = 300) {
  function walk(curReal, curVirtual, depth) {
    if (outEntries.length >= limit || depth > maxDepth) return;
    let dirItems;
    try {
      dirItems = fs.readdirSync(curReal, { withFileTypes: true });
    } catch (_) {
      return;
    }
    dirItems.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const ent of dirItems) {
      if (outEntries.length >= limit) break;
      if (
        ent.name.startsWith('.') &&
        ent.name !== '.env' &&
        !(ent.isDirectory() && ALLOWED_DOT_DIRS.has(ent.name.toLowerCase()))
      ) {
        continue;
      }
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;

      const fullReal = safeRealpath(path.join(curReal, ent.name));
      if (!fullReal || !isPathInsideDir(fullReal, rootReal)) continue;

      const vPath = curVirtual ? `${curVirtual}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!filterExtSet) {
          outEntries.push({
            virtualPath: vPath,
            name: ent.name,
            type: 'dir',
            sizeBytes: 0
          });
        }
        if (depth < maxDepth) {
          walk(fullReal, vPath, depth + 1);
        }
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (filterExtSet && !filterExtSet.has(ext)) continue;
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(fullReal).size;
        } catch (_) {}
        outEntries.push({
          virtualPath: vPath,
          name: ent.name,
          type: classifyExtension(fullReal),
          ext,
          sizeBytes
        });
      }
    }
  }
  walk(rootReal, virtualPrefix, 1);
}

function normalizeFilterExt(filterExt) {
  if (!filterExt || !String(filterExt).trim()) return null;
  const parts = String(filterExt)
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((s) => (s.startsWith('.') ? s : `.${s}`));
  return parts.length ? new Set(parts) : null;
}

function toolListFiles({ directory, max_depth = 3, filter_ext } = {}, ctx) {
  const depth = Math.max(1, Math.min(5, Number(max_depth) || 3));
  const filterSet = normalizeFilterExt(filter_ext);
  const authCtx = buildAuthorizedRoots(ctx);
  const entries = [];
  const limit = 300;

  if (directory && String(directory).trim()) {
    const dirClean = String(directory).trim().toLowerCase();
    if (dirClean === 'generated') {
      for (const g of authCtx.generatedList) {
        const ext = path.extname(g.fileName).toLowerCase();
        if (filterSet && !filterSet.has(ext)) continue;
        entries.push({
          virtualPath: g.virtualPath,
          name: g.fileName,
          type: 'image',
          ext,
          sizeBytes: fs.statSync(g.realPath).size
        });
      }
      return { entries: entries.slice(0, limit), truncated: entries.length > limit, totalCount: entries.length };
    }

    const resolved = resolveAuthorizedPath(directory, ctx);
    if (resolved.kind !== 'dir') {
      return {
        entries: [
          {
            virtualPath: resolved.virtualPath,
            name: path.basename(resolved.realPath),
            type: resolved.kind,
            sizeBytes: fs.statSync(resolved.realPath).size
          }
        ],
        truncated: false,
        totalCount: 1
      };
    }
    walkDirectoryEntries(resolved.realPath, resolved.virtualPath, depth, filterSet, entries, limit);
    return {
      entries,
      truncated: entries.length >= limit,
      totalCount: entries.length
    };
  }

  // No directory -> overview across uploads, workspaces, and generated images
  for (const f of ctx.session.uploadedFiles || []) {
    if (!f.filePath || !fs.existsSync(f.filePath)) continue;
    const ext = path.extname(f.filePath).toLowerCase();
    if (filterSet && !filterSet.has(ext)) continue;
    entries.push({
      virtualPath: `uploads/${path.basename(f.filePath)}`,
      name: f.name || path.basename(f.filePath),
      type: f.kind || classifyExtension(f.filePath),
      ext,
      sizeBytes: f.sizeBytes || 0,
      entryCount: f.entryCount || undefined
    });
  }

  for (const ws of authCtx.workspaceRoots) {
    if (entries.length >= limit) break;
    walkDirectoryEntries(ws.realPath, ws.alias, depth, filterSet, entries, limit);
  }

  for (const g of authCtx.generatedList) {
    if (entries.length >= limit) break;
    const ext = path.extname(g.fileName).toLowerCase();
    if (filterSet && !filterSet.has(ext)) continue;
    entries.push({
      virtualPath: g.virtualPath,
      name: g.fileName,
      type: 'image',
      ext,
      sizeBytes: fs.statSync(g.realPath).size
    });
  }

  return {
    entries,
    truncated: entries.length >= limit,
    totalCount: entries.length,
    mountedWorkspaces: authCtx.workspaceRoots.map((w) => ({ alias: w.alias, dirPath: w.dirPath }))
  };
}

function sliceLinesWithCap(text, startLineInput = 1, endLineInput = null, maxChars = MAX_READ_CHARS) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const totalLines = lines.length;
  const startLine = Math.max(1, Number(startLineInput) || 1);
  const requestedEnd = endLineInput ? Math.min(totalLines, Number(endLineInput)) : totalLines;
  const numbered = [];
  let charCount = 0;
  let actualEnd = startLine - 1;

  for (let ln = startLine; ln <= requestedEnd && ln <= totalLines; ln++) {
    const formatted = `L${ln}: ${lines[ln - 1]}`;
    if (numbered.length > 0 && charCount + formatted.length + 1 > maxChars) {
      break;
    }
    numbered.push(formatted);
    charCount += formatted.length + 1;
    actualEnd = ln;
  }

  return {
    content: numbered.join('\n'),
    startLine,
    endLine: actualEnd,
    totalLines,
    hasMore: actualEnd < totalLines
  };
}

function toolReadFile({ path: reqPath, start_line = 1, end_line = null, entry_query = '' } = {}, ctx) {
  const resolved = resolveAuthorizedPath(reqPath, ctx);
  if (resolved.kind === 'dir') {
    throw new Error(`"${reqPath}" 是一个目录，请改用 list_files 列出目录内容`);
  }

  const stat = fs.statSync(resolved.realPath);
  const ext = path.extname(resolved.realPath).toLowerCase();

  // Handle Image / Embedded PNG Character Card
  if (IMAGE_EXTS.has(ext)) {
    const chara = extractPngCharaChunk(resolved.realPath);
    if (chara) {
      const wb = parseWorldbookJson({ data: chara });
      const formatted = [
        wb.characterSummary || `角色名称: ${chara.name || '(未命名)'}`,
        wb.entries?.length ? '\n=== 内嵌世界书条目 ===\n' + formatWorldbookEntriesBlock(wb.entries) : ''
      ]
        .filter(Boolean)
        .join('\n');
      const sliced = sliceLinesWithCap(formatted, start_line, end_line);
      return {
        virtualPath: resolved.virtualPath,
        type: 'png_character_card',
        sizeBytes: stat.size,
        ...sliced
      };
    }

    const meta = inspectFileMetadata(resolved.realPath);
    return {
      virtualPath: resolved.virtualPath,
      type: 'image',
      width: meta.width,
      height: meta.height,
      sizeBytes: stat.size,
      note: '这是一个图像文件。如需查看画面细节，请调用 inspect_image；如需基于它生图或改图，请直接把该虚拟路径传入 generate_image 的 reference_images 参数。'
    };
  }

  // Extract document text
  let rawText = '';
  let formatType = 'text';
  if (ext === '.docx') {
    rawText = extractDocxText(resolved.realPath);
    formatType = 'docx';
  } else if (ext === '.pdf') {
    rawText = extractPdfTextBestEffort(resolved.realPath);
    formatType = 'pdf';
  } else {
    if (stat.size > 15 * 1024 * 1024) {
      throw new Error(`文件过大 (${Math.round(stat.size / 1024 / 1024)}MB)，超过单次读取上限 15MB，请先用 search_files 搜索关键词`);
    }
    const buf = fs.readFileSync(resolved.realPath);
    rawText = decodeTextBuffer(buf);
  }

  // Handle Worldbook / Character Card JSON nicely
  if (ext === '.json') {
    const wb = parseWorldbookJson(rawText);
    if (wb.isWorldbook) {
      const q = String(entry_query || '').trim().toLowerCase();
      if (q) {
        const matched = wb.entries.filter(
          (e) =>
            e.title.toLowerCase().includes(q) ||
            e.keys.some((k) => k.toLowerCase().includes(q)) ||
            e.content.toLowerCase().includes(q)
        );
        const body =
          matched.length > 0
            ? formatWorldbookEntriesBlock(matched)
            : `未在世界书 "${wb.title}" 中找到包含 "${entry_query}" 的条目。`;
        const sliced = sliceLinesWithCap(body, start_line, end_line);
        return {
          virtualPath: resolved.virtualPath,
          type: 'worldbook',
          worldbookTitle: wb.title,
          matchedCount: matched.length,
          totalEntries: wb.entries.length,
          ...sliced
        };
      }

      const fullFormatted = [
        wb.characterSummary ? `=== 角色/世界观摘要 ===\n${wb.characterSummary}` : '',
        wb.entries.length ? `=== 世界书条目 (共 ${wb.entries.length} 条) ===\n${formatWorldbookEntriesBlock(wb.entries)}` : ''
      ]
        .filter(Boolean)
        .join('\n\n');

      // If compact enough, return directly by lines; otherwise return TOC + first entries on start_line=1
      if (fullFormatted.length <= MAX_READ_CHARS || start_line > 1 || end_line) {
        const sliced = sliceLinesWithCap(fullFormatted, start_line, end_line);
        return {
          virtualPath: resolved.virtualPath,
          type: 'worldbook',
          worldbookTitle: wb.title,
          totalEntries: wb.entries.length,
          ...sliced
        };
      }

      const tocLines = wb.entries.map(
        (e) =>
          `• #${e.index} [${e.title}] 关键词: ${e.keys.slice(0, 6).join(', ') || '无'} (${e.content.length}字)${
            e.enabled ? '' : ' [禁用]'
          }`
      );
      const headPreview = formatWorldbookEntriesBlock(wb.entries.slice(0, 5));
      const combined = [
        `世界书名称: ${wb.title} (共 ${wb.entries.length} 条条目，全文约 ${fullFormatted.length} 字)`,
        wb.characterSummary ? `\n--- 摘要 ---\n${wb.characterSummary.slice(0, 3000)}` : '',
        `\n--- 全部条目目录 (可用 read_file(entry_query="关键词") 或 search_files 精确调取) ---\n${tocLines.join('\n')}`,
        `\n--- 前 5 条预览 ---\n${headPreview}`
      ]
        .filter(Boolean)
        .join('\n');

      return {
        virtualPath: resolved.virtualPath,
        type: 'worldbook_toc',
        worldbookTitle: wb.title,
        totalEntries: wb.entries.length,
        content: combined.slice(0, MAX_READ_CHARS),
        hasMore: true
      };
    }
  }

  const sliced = sliceLinesWithCap(rawText, start_line, end_line);
  return {
    virtualPath: resolved.virtualPath,
    type: formatType,
    sizeBytes: stat.size,
    ...sliced
  };
}

function collectSearchableFiles(scopePath, ctx, maxFiles = 200) {
  const files = [];
  const seenReal = new Set();

  const pushFile = (realPath, virtualPath) => {
    if (files.length >= maxFiles) return;
    const norm = normalizeForCompare(realPath);
    if (seenReal.has(norm)) return;
    const ext = path.extname(realPath).toLowerCase();
    if (!TEXT_EXTS.has(ext) && ext !== '.docx') return;
    try {
      const st = fs.statSync(realPath);
      if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return;
      seenReal.add(norm);
      files.push({ realPath, virtualPath, ext });
    } catch (_) {}
  };

  const authCtx = buildAuthorizedRoots(ctx);
  if (scopePath && String(scopePath).trim()) {
    const resolved = resolveAuthorizedPath(scopePath, ctx);
    if (resolved.kind === 'dir') {
      const entries = [];
      walkDirectoryEntries(resolved.realPath, resolved.virtualPath, 5, null, entries, maxFiles);
      for (const ent of entries) {
        if (ent.type === 'dir') continue;
        try {
          const r = resolveAuthorizedPath(ent.virtualPath, ctx);
          pushFile(r.realPath, ent.virtualPath);
        } catch (_) {}
      }
    } else {
      pushFile(resolved.realPath, resolved.virtualPath);
    }
    return files;
  }

  for (const f of ctx.session.uploadedFiles || []) {
    if (f.filePath && fs.existsSync(f.filePath)) {
      const real = safeRealpath(f.filePath);
      if (real) pushFile(real, `uploads/${path.basename(f.filePath)}`);
    }
  }
  for (const ws of authCtx.workspaceRoots) {
    const entries = [];
    walkDirectoryEntries(ws.realPath, ws.alias, 5, null, entries, maxFiles);
    for (const ent of entries) {
      if (ent.type === 'dir') continue;
      const real = safeRealpath(path.join(ws.realPath, ent.virtualPath.slice(ws.alias.length + 1)));
      if (real) pushFile(real, ent.virtualPath);
    }
  }
  return files;
}

function toolSearchFiles({ query, path: scopePath, max_results = 30 } = {}, ctx) {
  const q = String(query || '').trim();
  if (!q) throw new Error('search_files 需要提供非空的搜索关键词 query');
  const qLower = q.toLowerCase();
  const limit = Math.max(1, Math.min(60, Number(max_results) || 30));

  const targets = collectSearchableFiles(scopePath, ctx, 200);
  const hits = [];

  for (const f of targets) {
    if (hits.length >= limit) break;
    let text = '';
    try {
      if (f.ext === '.docx') {
        text = extractDocxText(f.realPath);
      } else {
        text = decodeTextBuffer(fs.readFileSync(f.realPath));
      }
    } catch (_) {
      continue;
    }

    if (f.ext === '.json') {
      const wb = parseWorldbookJson(text);
      if (wb.isWorldbook) {
        if (wb.characterSummary && wb.characterSummary.toLowerCase().includes(qLower)) {
          const pos = wb.characterSummary.toLowerCase().indexOf(qLower);
          const snippet = wb.characterSummary.slice(Math.max(0, pos - 120), pos + 320);
          hits.push({
            virtualPath: f.virtualPath,
            kind: 'worldbook_summary',
            entryTitle: wb.title,
            snippet
          });
        }
        for (const e of wb.entries) {
          if (hits.length >= limit) break;
          const hay = `${e.title}\n${e.keys.join(',')}\n${e.content}`.toLowerCase();
          if (hay.includes(qLower)) {
            const idxInContent = e.content.toLowerCase().indexOf(qLower);
            const snippet =
              idxInContent >= 0
                ? e.content.slice(Math.max(0, idxInContent - 80), idxInContent + 320)
                : e.content.slice(0, 320);
            hits.push({
              virtualPath: f.virtualPath,
              kind: 'worldbook_entry',
              entryIndex: e.index,
              entryTitle: e.title,
              keys: e.keys,
              snippet
            });
          }
        }
        continue;
      }
    }

    const lines = text.replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length && hits.length < limit; i++) {
      if (lines[i].toLowerCase().includes(qLower)) {
        const ctxLines = [
          i > 0 ? `L${i}: ${lines[i - 1].slice(0, 140)}` : '',
          `> L${i + 1}: ${lines[i].slice(0, 260)}`,
          i + 1 < lines.length ? `L${i + 2}: ${lines[i + 1].slice(0, 140)}` : ''
        ]
          .filter(Boolean)
          .join('\n');
        hits.push({
          virtualPath: f.virtualPath,
          kind: 'text_line',
          line: i + 1,
          snippet: ctxLines
        });
      }
    }
  }

  return {
    query: q,
    scannedFiles: targets.length,
    hitCount: hits.length,
    hits
  };
}

function formatBytesCompact(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getWorkspaceOverviewForPrompt(ctx) {
  const authCtx = buildAuthorizedRoots(ctx);
  const lines = [];

  if (authCtx.workspaceRoots.length > 0) {
    lines.push('【已挂载本机工作区目录 (Codex 模式，可读写探索)】');
    for (const ws of authCtx.workspaceRoots) {
      const topItems = [];
      walkDirectoryEntries(ws.realPath, ws.alias, 1, null, topItems, 25);
      const itemSummary = topItems.length
        ? topItems.map((it) => `${it.type === 'dir' ? '📁' : ''}${it.name}`).join(', ')
        : '(空目录)';
      lines.push(`- 虚拟根目录 "${ws.alias}/" (本机路径: ${ws.dirPath}): ${itemSummary}`);
    }
  } else {
    lines.push('【本机工作区目录】暂未挂载本机文件夹（若用户需要从本地目录读文件，可提示其点击左侧/顶部【挂载本机目录】或直接把文件夹拖入窗口）。');
  }

  const uploaded = (ctx.session.uploadedFiles || []).filter((f) => f.filePath && fs.existsSync(f.filePath));
  if (uploaded.length > 0) {
    lines.push('\n【当前会话已上传的文件 / 世界书 / 参考图库】');
    for (const f of uploaded) {
      const vPath = `uploads/${path.basename(f.filePath)}`;
      const extra = f.entryCount
        ? `世界书, ${f.entryCount}条目`
        : f.charCount
          ? `文档, ${f.charCount}字`
          : f.width
            ? `图片, ${f.width}x${f.height}`
            : f.kind;
      lines.push(`- ${vPath} (显示名: "${f.name}", 类型: ${extra}, ${formatBytesCompact(f.sizeBytes)})`);
    }
  }

  if (authCtx.generatedList.length > 0) {
    lines.push('\n【本会话历史已生成的图片 (可直接作为 reference_images 传入 generate_image 进行连续修改)】');
    for (const g of authCtx.generatedList.slice(-12)) {
      lines.push(`- #${g.index} ${g.virtualPath}${g.prompt ? ` · 提示词摘要: ${g.prompt.slice(0, 60)}` : ''}`);
    }
  }

  if (ctx.session?.outputDirOverride) {
    lines.push(`\n【本会话图库重定向目录】新生成的图片将自动保存至工作区路径: ${ctx.session.outputDirOverride}`);
  }

  return lines.join('\n');
}

function getWorkspaceTreeForUI(session, storage) {
  const authCtx = buildAuthorizedRoots({ session, storage });
  const wsDirs = Array.isArray(session.workspaceDirs) ? session.workspaceDirs : [];

  const workspaces = wsDirs.map((dirPath) => {
    const norm = normalizeForCompare(dirPath);
    const matchedRoot = authCtx.workspaceRoots.find(
      (r) => normalizeForCompare(r.dirPath) === norm || normalizeForCompare(r.realPath) === norm
    );
    if (!matchedRoot) {
      return {
        dirPath,
        alias: path.basename(dirPath) || dirPath,
        exists: false,
        files: []
      };
    }
    const files = [];
    walkDirectoryEntries(matchedRoot.realPath, matchedRoot.alias, 3, null, files, 200);
    return {
      dirPath: matchedRoot.dirPath,
      alias: matchedRoot.alias,
      exists: true,
      files
    };
  });

  const uploadedFiles = (session.uploadedFiles || [])
    .filter((f) => f.filePath && fs.existsSync(f.filePath))
    .map((f) => ({
      ...f,
      virtualPath: `uploads/${path.basename(f.filePath)}`
    }));

  return {
    workspaces,
    uploadedFiles,
    generatedImages: authCtx.generatedList
  };
}

module.exports = {
  IMAGE_EXTS,
  TEXT_EXTS,
  DOC_EXTS,
  IGNORED_DIRS,
  classifyExtension,
  getMimeByExt,
  safeRealpath,
  decodeTextBuffer,
  extractDocxText,
  extractPdfTextBestEffort,
  extractPngCharaChunk,
  parseWorldbookJson,
  inspectFileMetadata,
  loadImageForVision,
  buildAuthorizedRoots,
  resolveAuthorizedPath,
  isPathInsideDir,
  toolListFiles,
  toolReadFile,
  toolSearchFiles,
  getWorkspaceOverviewForPrompt,
  getWorkspaceTreeForUI
};
