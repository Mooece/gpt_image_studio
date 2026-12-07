const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { decodeTextBuffer, isPathInsideDir, safeRealpath } = require('./workspaceService');

const IGNORED_SKILL_FILENAMES = new Set(['readme.md', 'changelog.md', 'license.md', 'contributing.md']);
const IGNORED_SCAN_DIRS = new Set([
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
  'references',
  'scripts',
  'assets',
  'templates'
]);

const WORKSPACE_SKILL_SUBDIRS = [
  '.agent/skills',
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  'skills',
  '.agent',
  '.agents',
  '.claude',
  '.codex'
];

const MAX_INLINE_TOTAL_CHARS = 16000;
const MAX_INLINE_SINGLE_CHARS = 10000;
const MAX_READ_SKILL_CHARS = 24000;

function normalizeForKey(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function makeSkillId(realFilePath) {
  const key = normalizeForKey(realFilePath);
  return `skill_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`;
}

/**
 * Parses SKILL.md / *.md with optional YAML frontmatter (single-line and >- / | multiline scalars).
 */
function parseSkillMarkdown(rawText, filePath) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  let frontmatterName = '';
  let frontmatterDesc = '';
  let body = normalized;

  const fmMatch = normalized.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
  if (fmMatch) {
    const fmRaw = fmMatch[1];
    body = normalized.slice(fmMatch[0].length);
    const lines = fmRaw.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        i++;
        continue;
      }
      const key = kv[1].toLowerCase();
      let val = kv[2].trim();

      if (/^[>|][+-]?$/.test(val)) {
        const blockLines = [];
        i++;
        while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === '')) {
          blockLines.push(lines[i].replace(/^\s{2}/, '').trimEnd());
          i++;
        }
        val = val.startsWith('>')
          ? blockLines.map((l) => l.trim()).filter(Boolean).join(' ')
          : blockLines.join('\n').trim();
      } else {
        val = val.replace(/^["']|["']$/g, '').trim();
        i++;
      }

      if (key === 'name' && val) frontmatterName = val;
      if (key === 'description' && val) frontmatterDesc = val;
    }
  }

  const baseName = path.basename(filePath || '');
  const stem = path.basename(filePath || '', path.extname(filePath || ''));
  const parentName = path.basename(path.dirname(filePath || ''));

  const fallbackName =
    /^skill\.md$/i.test(baseName) && parentName && !/^\.?(agent|agents|claude|codex|skills)$/i.test(parentName)
      ? parentName
      : stem || 'Untitled Skill';

  const name = frontmatterName || fallbackName;
  const trimmedBody = body.trim();
  const isEmpty = trimmedBody.length === 0;

  let description = frontmatterDesc;
  if (!description) {
    if (isEmpty) {
      description = '空技能文件（编辑填入内容后自动生效）';
    } else {
      const firstPara = trimmedBody
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('#') && !l.startsWith('```') && !l.startsWith('---'));
      description = (firstPara || trimmedBody).replace(/\s+/g, ' ').slice(0, 180);
    }
  }

  return {
    name,
    description,
    body: trimmedBody,
    isEmpty,
    charCount: trimmedBody.length
  };
}

function collectSiblingReferenceFiles(skillDir, mainFilePath) {
  const refs = [];
  const mainNorm = normalizeForKey(mainFilePath);
  const subFolders = ['references', 'templates', 'docs', 'examples'];

  for (const sub of subFolders) {
    const subPath = path.join(skillDir, sub);
    if (!fs.existsSync(subPath)) continue;
    try {
      if (!fs.statSync(subPath).isDirectory()) continue;
      const items = fs.readdirSync(subPath, { withFileTypes: true });
      for (const it of items) {
        if (refs.length >= 20) break;
        if (!it.isFile()) continue;
        const ext = path.extname(it.name).toLowerCase();
        if (!['.md', '.txt', '.json', '.yaml', '.yml'].includes(ext)) continue;
        const fp = path.join(subPath, it.name);
        if (normalizeForKey(fp) === mainNorm) continue;
        refs.push(`${sub}/${it.name}`);
      }
    } catch (_) {}
  }
  return refs;
}

function buildSkillRecord(filePath, source, sourceLabel) {
  const realFile = safeRealpath(filePath);
  if (!realFile) return null;
  let stat;
  try {
    stat = fs.statSync(realFile);
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return null;
  } catch (_) {
    return null;
  }

  const rawText = decodeTextBuffer(fs.readFileSync(realFile));
  const parsed = parseSkillMarkdown(rawText, realFile);
  const skillDir = path.dirname(realFile);
  const referenceFiles = collectSiblingReferenceFiles(skillDir, realFile);

  return {
    id: makeSkillId(realFile),
    name: parsed.name,
    description: parsed.description,
    filePath: realFile,
    skillDir,
    source,
    sourceLabel,
    charCount: parsed.charCount,
    isEmpty: parsed.isEmpty,
    referenceFiles
  };
}

/**
 * Scan a directory for Agent Skills.
 * Supports:
 *  - Workspace auto-discovery: .agent/Skills.md, .agent/*.md, .agent/skills/** /SKILL.md, .agents/skills/, .claude/skills/, .codex/skills/, skills/
 *  - Direct skills directory import: folder with SKILL.md directly, nested <name>/SKILL.md, or flat *.md files
 */
function scanSkillsInDirectory(rootDir, source, sourceLabel = '') {
  const realRoot = safeRealpath(rootDir);
  if (!realRoot) return [];
  try {
    if (!fs.statSync(realRoot).isDirectory()) return [];
  } catch (_) {
    return [];
  }

  const found = [];
  const seenFiles = new Set();
  const baseLabel = sourceLabel || path.basename(rootDir) || rootDir;

  const registerFile = (fp, labelSuffix = '') => {
    const rf = safeRealpath(fp);
    if (!rf) return;
    const key = normalizeForKey(rf);
    if (seenFiles.has(key)) return;
    const rec = buildSkillRecord(rf, source, labelSuffix ? `${baseLabel}/${labelSuffix}` : baseLabel);
    if (rec) {
      seenFiles.add(key);
      found.push(rec);
    }
  };

  const scanRecursive = (dirPath, labelSuffix, depth = 0, allowDirectMd = true) => {
    if (depth > 3 || found.length >= 120) return;
    let items;
    try {
      items = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }

    // Check SKILL.md first in this directory
    const skillMdItem = items.find((it) => it.isFile() && /^skill\.md$/i.test(it.name));
    if (skillMdItem) {
      registerFile(path.join(dirPath, skillMdItem.name), labelSuffix);
      return; // A folder with SKILL.md is a single skill root (sibling .md files live in references/)
    }

    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const it of items) {
      if (found.length >= 120) break;
      if (it.isFile() && allowDirectMd && /\.md$/i.test(it.name)) {
        if (IGNORED_SKILL_FILENAMES.has(it.name.toLowerCase())) continue;
        registerFile(path.join(dirPath, it.name), labelSuffix);
      } else if (it.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(it.name.toLowerCase())) continue;
        if (it.name.startsWith('.') && !['.agent', '.agents', '.claude', '.codex'].includes(it.name.toLowerCase())) {
          continue;
        }
        scanRecursive(path.join(dirPath, it.name), labelSuffix, depth + 1, depth === 0 && allowDirectMd);
      }
    }
  };

  if (source === 'workspace') {
    for (const relSub of WORKSPACE_SKILL_SUBDIRS) {
      const subFull = path.join(realRoot, ...relSub.split('/'));
      if (!fs.existsSync(subFull)) continue;
      try {
        if (!fs.statSync(subFull).isDirectory()) continue;
      } catch (_) {
        continue;
      }
      scanRecursive(subFull, relSub, 0, true);
    }
    return found;
  }

  // Imported skills directory (global_dir or session_dir)
  // Also check if user imported a project root containing .agent/.agents/skills
  let hasDirectSkill = false;
  try {
    const rootItems = fs.readdirSync(realRoot, { withFileTypes: true });
    hasDirectSkill = rootItems.some((it) => it.isFile() && /^skill\.md$/i.test(it.name));
  } catch (_) {}

  if (hasDirectSkill) {
    scanRecursive(realRoot, '', 0, true);
  } else {
    scanRecursive(realRoot, '', 0, true);
    // Also inspect .agent / .agents if present in imported root
    for (const dotSub of ['.agent', '.agents']) {
      const dotFull = path.join(realRoot, dotSub);
      if (fs.existsSync(dotFull)) {
        try {
          if (fs.statSync(dotFull).isDirectory()) {
            scanRecursive(dotFull, dotSub, 0, true);
          }
        } catch (_) {}
      }
    }
  }

  return found;
}

function discoverSkillsForSession(session, config = {}) {
  const skills = [];
  const seenFiles = new Set();
  const disabledSet = new Set(Array.isArray(session?.disabledSkillIds) ? session.disabledSkillIds : []);

  const addBatch = (list) => {
    for (const sk of list) {
      const key = normalizeForKey(sk.filePath);
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      skills.push({
        ...sk,
        enabled: !disabledSet.has(sk.id)
      });
    }
  };

  // 1. Workspace auto-discovered skills (highest priority)
  for (const wsDir of session?.workspaceDirs || []) {
    addBatch(scanSkillsInDirectory(wsDir, 'workspace', path.basename(wsDir) || wsDir));
  }

  // 2. Session-specific imported skill directories
  for (const sDir of session?.skillDirs || []) {
    addBatch(scanSkillsInDirectory(sDir, 'session_dir', path.basename(sDir) || sDir));
  }

  // 3. Global imported skill directories
  for (const gDir of config?.skillDirs || []) {
    addBatch(scanSkillsInDirectory(gDir, 'global_dir', path.basename(gDir) || gDir));
  }

  return skills;
}

function buildSkillsPromptSection(skills) {
  const active = (skills || []).filter((s) => s.enabled && !s.isEmpty);
  if (active.length === 0) return '';

  const lines = [
    '\n## 已激活的 Agent Skills（请严格遵守以下技能规范执行任务）',
    '<available_skills>'
  ];

  for (const sk of active) {
    const refNote = sk.referenceFiles?.length
      ? ` | 附加参考文档: ${sk.referenceFiles.join(', ')}`
      : '';
    lines.push(
      `- **${sk.name}** (${sk.sourceLabel}, ${sk.charCount}字${refNote}): ${sk.description}`
    );
  }
  lines.push('</available_skills>');
  lines.push(
    '提示：若下方已内联完整技能正文，请直接遵照执行；若某技能未内联或你需要查阅技能目录下的 `references/` 附加文档，请调用 `read_skill({ name, relative_path? })`。'
  );

  // Smart auto-inline within character budget
  let budgetLeft = MAX_INLINE_TOTAL_CHARS;
  const inlinedBlocks = [];
  for (const sk of active) {
    if (sk.charCount <= 0 || sk.charCount > MAX_INLINE_SINGLE_CHARS) continue;
    if (sk.charCount > budgetLeft) continue;
    try {
      const raw = decodeTextBuffer(fs.readFileSync(sk.filePath));
      const parsed = parseSkillMarkdown(raw, sk.filePath);
      if (parsed.body) {
        inlinedBlocks.push(`### Active Skill: ${sk.name}\n${parsed.body}`);
        budgetLeft -= parsed.body.length;
      }
    } catch (_) {}
  }

  if (inlinedBlocks.length > 0) {
    lines.push('\n' + inlinedBlocks.join('\n\n---\n\n'));
  }

  return lines.join('\n');
}

function toolReadSkill({ name, relative_path = '' } = {}, { session, config }) {
  const q = String(name || '').trim();
  if (!q) {
    throw new Error('read_skill 需要提供技能名称 name');
  }
  const allSkills = discoverSkillsForSession(session, config).filter((s) => s.enabled);
  const qLower = q.toLowerCase();

  let target =
    allSkills.find((s) => s.name.toLowerCase() === qLower || s.id.toLowerCase() === qLower) ||
    allSkills.find((s) => s.name.toLowerCase().includes(qLower));

  if (!target) {
    throw new Error(
      `未找到已激活的 Skill "${q}"。当前可用 Skills: ${
        allSkills.map((s) => s.name).join(', ') || '无'
      }`
    );
  }

  if (!relative_path || !String(relative_path).trim()) {
    const raw = decodeTextBuffer(fs.readFileSync(target.filePath));
    const parsed = parseSkillMarkdown(raw, target.filePath);
    return {
      ok: true,
      name: target.name,
      source: target.sourceLabel,
      referenceFiles: target.referenceFiles,
      content: parsed.body.slice(0, MAX_READ_SKILL_CHARS),
      truncated: parsed.body.length > MAX_READ_SKILL_CHARS
    };
  }

  const cleanRel = String(relative_path).trim().replace(/^[/\\]+/, '');
  const resolvedCandidate = path.resolve(target.skillDir, cleanRel);
  const realTarget = safeRealpath(resolvedCandidate);
  const realSkillDir = safeRealpath(target.skillDir);

  if (!realTarget || !realSkillDir || !isPathInsideDir(realTarget, realSkillDir)) {
    throw new Error(`安全限制：Skill 附加路径 "${relative_path}" 超出技能目录范围或不存在`);
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`"${relative_path}" 不是文件`);
  }
  const content = decodeTextBuffer(fs.readFileSync(realTarget));
  return {
    ok: true,
    name: target.name,
    relativePath: cleanRel.replace(/\\/g, '/'),
    content: content.slice(0, MAX_READ_SKILL_CHARS),
    truncated: content.length > MAX_READ_SKILL_CHARS
  };
}

module.exports = {
  parseSkillMarkdown,
  scanSkillsInDirectory,
  discoverSkillsForSession,
  buildSkillsPromptSection,
  toolReadSkill
};
