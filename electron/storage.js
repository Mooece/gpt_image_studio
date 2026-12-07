const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { inspectFileMetadata, classifyExtension, isPathInsideDir } = require('./workspaceService');

function parseChannelConnectionInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('请输入有效的配置内容');
  }

  let text = rawInput.trim();

  // Handle markdown-escaped JSON strings such as {"\_type":"newapi_channel_conn","url":"https\://api.example.com",...}
  const unescapedCandidate = text
    .replace(/\\_/g, '_')
    .replace(/\\:/g, ':')
    .replace(/\\\//g, '/');

  // 1. Try JSON parsing first
  const jsonStart = unescapedCandidate.indexOf('{');
  const jsonEnd = unescapedCandidate.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    const jsonSlice = unescapedCandidate.slice(jsonStart, jsonEnd + 1);
    try {
      const parsed = JSON.parse(jsonSlice);
      // Direct NewAPI channel connection format or generic { url/baseUrl/address, key/apiKey/token }
      const url =
        parsed.url ||
        parsed.baseUrl ||
        parsed.base_url ||
        parsed.address ||
        parsed.server ||
        parsed?.settings?.baseURL ||
        parsed?.keyVaults?.openai?.baseURL ||
        '';
      const key =
        parsed.key ||
        parsed.apiKey ||
        parsed.api_key ||
        parsed.token ||
        parsed?.settings?.apiKey ||
        parsed?.keyVaults?.openai?.apiKey ||
        '';
      const name = parsed.name || parsed.title || parsed.label || '';

      if (url || key) {
        return {
          url: normalizeBaseUrl(url),
          key: String(key).trim(),
          name: String(name).trim(),
          rawType: parsed._type || 'json'
        };
      }
    } catch (_) {
      // Fall through to regex extraction
    }
  }

  // 2. Fallback regex extraction for URL + sk-key in plain text
  const urlMatch = unescapedCandidate.match(/https?:\/\/[^\s"'<>]+/i);
  const keyMatch = unescapedCandidate.match(/sk-[A-Za-z0-9_-]{12,}/);

  if (!urlMatch && !keyMatch) {
    throw new Error('未能识别出有效的站点 URL 或 sk- 开头的 API Key');
  }

  return {
    url: urlMatch ? normalizeBaseUrl(urlMatch[0]) : '',
    key: keyMatch ? keyMatch[0].trim() : '',
    name: '',
    rawType: 'text'
  };
}

function normalizeBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let url = rawUrl
    .trim()
    .replace(/\\:/g, ':')
    .replace(/\\\//g, '/');

  if (url && !/^https?:\/\//i.test(url)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url);
    url = (isLocal ? 'http://' : 'https://') + url;
  }

  // Strip common endpoint suffixes if user pasted full endpoint URL
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/v1\/images\/(generations|edits)$/i, '');
  url = url.replace(/\/v1\/chat\/completions$/i, '');
  url = url.replace(/\/v1\/responses$/i, '');
  url = url.replace(/\/v1\/models$/i, '');
  url = url.replace(/\/v1$/i, '');
  url = url.replace(/\/+$/, '');
  return url;
}

function detectImageExtension(buffer, fallbackFormat = 'png') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return fallbackFormat || 'png';
  }
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  // GIF: 47 49 46 38
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return 'gif';
  }
  // WEBP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'webp';
  }
  const headStr = buffer.subarray(0, 200).toString('utf8').trim();
  if (headStr.startsWith('<svg') || headStr.includes('<svg')) {
    return 'svg';
  }
  return fallbackFormat === 'jpeg' ? 'jpg' : (fallbackFormat || 'png');
}

function composePromptWithPreset(rawPrompt, { session = null, config = null, includeGlobal = true } = {}) {
  const base = String(rawPrompt || '').trim();
  const parts = [];
  const globalPreset =
    includeGlobal && !session?.disableGlobalImagePreset
      ? String(config?.defaultImagePresetPrompt || '').trim()
      : '';
  const sessionPresetEnabled = session?.imagePresetEnabled !== false;
  const sessionPreset = sessionPresetEnabled ? String(session?.imagePresetPrompt || '').trim() : '';

  if (globalPreset && !base.includes(globalPreset)) {
    parts.push(globalPreset);
  }
  if (sessionPreset && !base.includes(sessionPreset) && sessionPreset !== globalPreset) {
    parts.push(sessionPreset);
  }

  if (parts.length === 0) return base;
  const presetText = parts.join('\n');
  if (!base) return presetText;

  const pos = session?.imagePresetPosition === 'prefix' ? 'prefix' : 'suffix';
  return pos === 'prefix' ? `${presetText}\n\n${base}` : `${base}\n\n${presetText}`;
}

class StorageManager {
  constructor(app, projectRoot) {
    this.app = app;
    this.userDataDir = app.getPath('userData');
    this.projectRoot = projectRoot;

    // Prefer portable ./data & ./outputs inside workspace if writable, otherwise userData
    let baseDataDir = path.join(projectRoot, 'data');
    let defaultOutputDir = path.join(projectRoot, 'outputs');
    try {
      // If running inside packaged asar, resolve persistent portable root:
      // 1) electron-builder portable .exe sets PORTABLE_EXECUTABLE_DIR to the folder containing the .exe
      // 2) unpacked release/win-unpacked/ build shares workspace-level ./data & ./outputs
      // 3) otherwise use exe directory (falls back to userData if read-only, e.g. Program Files)
      if (projectRoot.includes('app.asar')) {
        const portableEnvDir = String(process.env.PORTABLE_EXECUTABLE_DIR || '').trim();
        const exeDir = path.dirname(app.getPath('exe'));
        const isInsideReleaseDir =
          path.basename(exeDir).toLowerCase() === 'win-unpacked' &&
          path.basename(path.dirname(exeDir)).toLowerCase().startsWith('release');
        const portableRoot = portableEnvDir
          ? portableEnvDir
          : isInsideReleaseDir
            ? path.resolve(exeDir, '..', '..')
            : exeDir;
        baseDataDir = path.join(portableRoot, 'data');
        defaultOutputDir = path.join(portableRoot, 'outputs');
      }
      fs.mkdirSync(baseDataDir, { recursive: true });
      fs.mkdirSync(defaultOutputDir, { recursive: true });
    } catch (_) {
      baseDataDir = this.userDataDir;
      defaultOutputDir = path.join(app.getPath('pictures'), 'GPT-Image-Studio');
      fs.mkdirSync(baseDataDir, { recursive: true });
      fs.mkdirSync(defaultOutputDir, { recursive: true });
    }

    this.dataDir = baseDataDir;
    this.defaultOutputDir = defaultOutputDir;
    this.chatUploadsDir = path.join(this.dataDir, 'chat-uploads');
    fs.mkdirSync(this.chatUploadsDir, { recursive: true });
    this.configPath = path.join(this.dataDir, 'config.json');
    this.historyPath = path.join(this.dataDir, 'history.json');
    this.chatsPath = path.join(this.dataDir, 'chats.json');

    this.config = this._loadConfig();
    this.history = this._loadHistory();
    this.chats = this._loadChats();
  }

  _getDefaultConfig() {
    return {
      activeStationId: '',
      chatStationId: '',
      defaultChatModel: '',
      defaultAgentSystemPrompt: '',
      defaultImagePresetPrompt: '',
      imagePresets: [],
      defaultWorkspaceDirs: [],
      savedWorkspaces: [],
      pinnedWorkspaces: [],
      collapsedWorkspaces: [],
      skillDirs: [],
      outputDir: this.defaultOutputDir,
      autoSaveImages: true,
      stations: [],
      lastParams: {
        mode: 'generate',
        model: 'gpt-image-1',
        size: '1024x1024',
        customWidth: 1536,
        customHeight: 864,
        quality: 'default',
        background: 'auto',
        output_format: 'default',
        output_compression: 100,
        n: 1,
        complexity: 'default',
        input_fidelity: 'default',
        moderation: 'default',
        response_format: 'default',
        multipartArrayMode: 'auto',
        extraJson: ''
      }
    };
  }

  _loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        const defaults = this._getDefaultConfig();
        const merged = {
          ...defaults,
          ...raw,
          lastParams: {
            ...defaults.lastParams,
            ...(raw.lastParams || {})
          }
        };
        if (!Array.isArray(merged.stations)) {
          merged.stations = [];
          merged.activeStationId = '';
        }
        if (!Array.isArray(merged.defaultWorkspaceDirs)) {
          merged.defaultWorkspaceDirs = [];
        }
        if (!Array.isArray(merged.savedWorkspaces)) {
          merged.savedWorkspaces = [];
        }
        if (!Array.isArray(merged.pinnedWorkspaces)) {
          merged.pinnedWorkspaces = [];
        }
        if (!Array.isArray(merged.collapsedWorkspaces)) {
          merged.collapsedWorkspaces = [];
        }
        if (!Array.isArray(merged.skillDirs)) {
          merged.skillDirs = [];
        }
        if (!Array.isArray(merged.imagePresets)) {
          merged.imagePresets = [];
        }
        if (typeof merged.defaultImagePresetPrompt !== 'string') {
          merged.defaultImagePresetPrompt = '';
        }
        return merged;
      }
    } catch (err) {
      console.error('Failed to load config.json:', err);
    }
    const initial = this._getDefaultConfig();
    this._writeJsonAtomic(this.configPath, initial);
    return initial;
  }

  _loadHistory() {
    try {
      if (fs.existsSync(this.historyPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (err) {
      console.error('Failed to load history.json:', err);
    }
    return [];
  }

  _loadChats() {
    try {
      if (fs.existsSync(this.chatsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.chatsPath, 'utf8'));
        if (Array.isArray(parsed)) {
          return parsed.map((c) => ({
            ...c,
            chatMode:
              c.chatMode ||
              (Array.isArray(c.messages) && c.messages.length > 0 ? 'direct_image' : 'agent'),
            workspaceDirs: Array.isArray(c.workspaceDirs) ? c.workspaceDirs : [],
            uploadedFiles: Array.isArray(c.uploadedFiles) ? c.uploadedFiles : [],
            skillDirs: Array.isArray(c.skillDirs) ? c.skillDirs : [],
            disabledSkillIds: Array.isArray(c.disabledSkillIds) ? c.disabledSkillIds : [],
            outputDirOverride: typeof c.outputDirOverride === 'string' ? c.outputDirOverride : '',
            imagePresetPrompt: typeof c.imagePresetPrompt === 'string' ? c.imagePresetPrompt : '',
            imagePresetEnabled:
              c.imagePresetEnabled !== undefined
                ? Boolean(c.imagePresetEnabled)
                : Boolean(String(c.imagePresetPrompt || '').trim()),
            imagePresetPosition: c.imagePresetPosition === 'prefix' ? 'prefix' : 'suffix',
            disableGlobalImagePreset: Boolean(c.disableGlobalImagePreset),
            pinned: Boolean(c.pinned),
            pinnedAt: Number(c.pinnedAt) || 0,
            customSystemPrompt: c.customSystemPrompt || ''
          }));
        }
      }
    } catch (err) {
      console.error('Failed to load chats.json:', err);
    }
    return [];
  }

  saveChatUploadDataUrl(dataUrl, originalName = 'upload.png', sessionId = '') {
    const match = String(dataUrl || '').match(/^data:([^;,]+)?;base64,(.+)$/s);
    const buf = Buffer.from(match ? match[2] : String(dataUrl || ''), 'base64');
    const ext = detectImageExtension(buf, path.extname(originalName).replace('.', '') || 'png');
    const targetDir = sessionId ? path.join(this.chatUploadsDir, sessionId) : this.chatUploadsDir;
    fs.mkdirSync(targetDir, { recursive: true });
    const baseSlug =
      path
        .basename(originalName || 'image', path.extname(originalName || ''))
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .slice(0, 32) || 'ref';
    let fileName = `${baseSlug}.${ext}`;
    let filePath = path.join(targetDir, fileName);
    let idx = 2;
    while (fs.existsSync(filePath)) {
      fileName = `${baseSlug}_${idx++}.${ext}`;
      filePath = path.join(targetDir, fileName);
    }
    fs.writeFileSync(filePath, buf);
    let meta = { name: originalName || fileName, filePath, kind: 'image', sizeBytes: buf.length };
    try {
      meta = { ...inspectFileMetadata(filePath, originalName || fileName) };
    } catch (_) {}
    return meta;
  }

  saveChatUploadedFile({ sessionId, sourceFilePath = '', dataUrl = '', originalName = '' }) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');

    const sessionDir = path.join(this.chatUploadsDir, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    let destPath = '';
    const displayName = originalName || (sourceFilePath ? path.basename(sourceFilePath) : 'upload.dat');

    if (sourceFilePath && fs.existsSync(sourceFilePath)) {
      const ext = path.extname(sourceFilePath);
      const baseSlug =
        path
          .basename(displayName, path.extname(displayName))
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
          .slice(0, 48) || 'file';

      // Reuse identical existing copy in session folder if already uploaded
      const candidate = path.join(sessionDir, `${baseSlug}${ext}`);
      if (fs.existsSync(candidate)) {
        try {
          const srcBuf = fs.readFileSync(sourceFilePath);
          const dstBuf = fs.readFileSync(candidate);
          if (srcBuf.equals(dstBuf)) {
            destPath = candidate;
          }
        } catch (_) {}
      }

      if (!destPath) {
        destPath = candidate;
        let idx = 2;
        while (fs.existsSync(destPath)) {
          destPath = path.join(sessionDir, `${baseSlug}_${idx++}${ext}`);
        }
        fs.copyFileSync(sourceFilePath, destPath);
      }
    } else if (dataUrl) {
      const saved = this.saveChatUploadDataUrl(dataUrl, displayName, sessionId);
      destPath = saved.filePath;
    } else {
      throw new Error(`无法读取上传文件: ${displayName}`);
    }

    const meta = inspectFileMetadata(destPath, displayName);
    const record = {
      id: `ufile-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      ...meta,
      addedAt: Date.now()
    };

    if (!Array.isArray(session.uploadedFiles)) {
      session.uploadedFiles = [];
    }
    const existingIdx = session.uploadedFiles.findIndex(
      (f) => f.filePath && path.resolve(f.filePath) === path.resolve(destPath)
    );
    if (existingIdx >= 0) {
      session.uploadedFiles[existingIdx] = { ...session.uploadedFiles[existingIdx], ...record };
    } else {
      session.uploadedFiles.push(record);
    }

    session.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return { session, fileRecord: existingIdx >= 0 ? session.uploadedFiles[existingIdx] : record };
  }

  removeChatUploadedFile(sessionId, fileId) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    session.uploadedFiles = (session.uploadedFiles || []).filter((f) => f.id !== fileId);
    session.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  addChatWorkspaceDir(sessionId, dirPath) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    const resolved = path.resolve(String(dirPath || '').trim());
    if (!resolved || !fs.existsSync(resolved)) {
      throw new Error(`目录不存在: ${dirPath}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`所选路径不是文件夹: ${dirPath}`);
    }
    if (!Array.isArray(session.workspaceDirs)) {
      session.workspaceDirs = [];
    }
    const existsAlready = session.workspaceDirs.some((d) =>
      process.platform === 'win32'
        ? path.resolve(d).toLowerCase() === resolved.toLowerCase()
        : path.resolve(d) === resolved
    );
    if (!existsAlready) {
      session.workspaceDirs.push(resolved);
      session.updatedAt = Date.now();
      this._writeJsonAtomic(this.chatsPath, this.chats);
    }
    return session;
  }

  removeChatWorkspaceDir(sessionId, dirPath) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    const resolved = path.resolve(String(dirPath || '').trim());
    session.workspaceDirs = (session.workspaceDirs || []).filter((d) =>
      process.platform === 'win32'
        ? path.resolve(d).toLowerCase() !== resolved.toLowerCase()
        : path.resolve(d) !== resolved
    );
    // If outputDirOverride pointed inside the removed workspace, cleanly revert to default gallery
    if (session.outputDirOverride && isPathInsideDir(path.resolve(session.outputDirOverride), resolved)) {
      session.outputDirOverride = '';
    }
    session.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  addGlobalSkillDir(dirPath) {
    const resolved = path.resolve(String(dirPath || '').trim());
    if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Skills 目录不存在或不是文件夹: ${dirPath}`);
    }
    if (!Array.isArray(this.config.skillDirs)) this.config.skillDirs = [];
    const exists = this.config.skillDirs.some((d) =>
      process.platform === 'win32'
        ? path.resolve(d).toLowerCase() === resolved.toLowerCase()
        : path.resolve(d) === resolved
    );
    if (!exists) {
      this.config.skillDirs.push(resolved);
      this._writeJsonAtomic(this.configPath, this.config);
    }
    return this.config;
  }

  removeGlobalSkillDir(dirPath) {
    const resolved = path.resolve(String(dirPath || '').trim());
    this.config.skillDirs = (this.config.skillDirs || []).filter((d) =>
      process.platform === 'win32'
        ? path.resolve(d).toLowerCase() !== resolved.toLowerCase()
        : path.resolve(d) !== resolved
    );
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  addChatSkillDir(sessionId, dirPath) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    const resolved = path.resolve(String(dirPath || '').trim());
    if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Skills 目录不存在或不是文件夹: ${dirPath}`);
    }
    if (!Array.isArray(session.skillDirs)) session.skillDirs = [];
    const exists = session.skillDirs.some((d) =>
      process.platform === 'win32'
        ? path.resolve(d).toLowerCase() === resolved.toLowerCase()
        : path.resolve(d) === resolved
    );
    if (!exists) {
      session.skillDirs.push(resolved);
      session.updatedAt = Date.now();
      this._writeJsonAtomic(this.chatsPath, this.chats);
    }
    return session;
  }

  removeChatSkillDir(sessionId, dirPath) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    const resolved = path.resolve(String(dirPath || '').trim());
    session.skillDirs = (session.skillDirs || []).filter((d) =>
      process.platform === 'win32'
        ? path.resolve(d).toLowerCase() !== resolved.toLowerCase()
        : path.resolve(d) !== resolved
    );
    session.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  toggleChatSkill(sessionId, skillId, enabled) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    if (!Array.isArray(session.disabledSkillIds)) session.disabledSkillIds = [];
    const sid = String(skillId || '').trim();
    if (!sid) return session;
    if (enabled) {
      session.disabledSkillIds = session.disabledSkillIds.filter((id) => id !== sid);
    } else if (!session.disabledSkillIds.includes(sid)) {
      session.disabledSkillIds.push(sid);
    }
    session.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  setChatOutputDir(sessionId, dirPath) {
    const session = this.chats.find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    const clean = String(dirPath || '').trim();
    if (!clean) {
      session.outputDirOverride = '';
    } else {
      const resolved = path.resolve(clean);
      fs.mkdirSync(resolved, { recursive: true });
      session.outputDirOverride = resolved;
    }
    session.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  listChats() {
    return this.chats;
  }

  createChatSession(init = {}) {
    const activeSt = this.getActiveStation();
    const chatSt = this.getChatStation();
    const session = {
      id: `chat-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      title: init.title || '新对话生图',
      chatMode: init.chatMode || 'agent', // 'agent' | 'direct_image'
      chatStationId: init.chatStationId !== undefined ? init.chatStationId : this.config.chatStationId || '',
      chatModel:
        init.chatModel ||
        this.config.defaultChatModel ||
        chatSt?.defaultChatModel ||
        '',
      imageStationId:
        init.imageStationId !== undefined ? init.imageStationId : this.config.activeStationId || '',
      model: init.model || this.config?.lastParams?.model || activeSt?.defaultModel || 'gpt-image-1',
      chatEngine: init.chatEngine || 'auto', // 'auto' | 'chat' | 'images_edit'
      aspectHint: init.aspectHint || 'auto',
      contextTurns: Number(init.contextTurns) || 10,
      workspaceDirs: Array.isArray(init.workspaceDirs)
        ? [...init.workspaceDirs]
        : [...(this.config.defaultWorkspaceDirs || [])],
      uploadedFiles: Array.isArray(init.uploadedFiles) ? [...init.uploadedFiles] : [],
      skillDirs: Array.isArray(init.skillDirs) ? [...init.skillDirs] : [],
      disabledSkillIds: Array.isArray(init.disabledSkillIds) ? [...init.disabledSkillIds] : [],
      outputDirOverride: typeof init.outputDirOverride === 'string' ? init.outputDirOverride : '',
      imagePresetPrompt: typeof init.imagePresetPrompt === 'string' ? init.imagePresetPrompt : '',
      imagePresetEnabled:
        init.imagePresetEnabled !== undefined
          ? Boolean(init.imagePresetEnabled)
          : Boolean(String(init.imagePresetPrompt || '').trim()),
      imagePresetPosition: init.imagePresetPosition === 'prefix' ? 'prefix' : 'suffix',
      disableGlobalImagePreset: Boolean(init.disableGlobalImagePreset),
      pinned: Boolean(init.pinned),
      pinnedAt: init.pinned ? Date.now() : 0,
      customSystemPrompt: init.customSystemPrompt || '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: []
    };
    this.chats.unshift(session);
    if (this.chats.length > 100) {
      this.chats = this.chats.slice(0, 100);
    }
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  updateChatSessionMeta(sessionId, patch = {}) {
    const s = this.chats.find((c) => c.id === sessionId);
    if (!s) throw new Error('未找到对应对话会话');
    if (patch.title !== undefined) s.title = String(patch.title).trim() || '未命名对话';
    if (patch.chatMode !== undefined) s.chatMode = patch.chatMode === 'direct_image' ? 'direct_image' : 'agent';
    if (patch.chatStationId !== undefined) s.chatStationId = String(patch.chatStationId || '').trim();
    if (patch.chatModel !== undefined) s.chatModel = String(patch.chatModel || '').trim();
    if (patch.imageStationId !== undefined) s.imageStationId = String(patch.imageStationId || '').trim();
    if (patch.model !== undefined) s.model = String(patch.model).trim();
    if (patch.chatEngine !== undefined) s.chatEngine = patch.chatEngine;
    if (patch.aspectHint !== undefined) s.aspectHint = patch.aspectHint;
    if (patch.contextTurns !== undefined) s.contextTurns = Math.max(1, Math.min(30, Number(patch.contextTurns) || 10));
    if (Array.isArray(patch.workspaceDirs)) s.workspaceDirs = [...patch.workspaceDirs];
    if (Array.isArray(patch.skillDirs)) s.skillDirs = [...patch.skillDirs];
    if (Array.isArray(patch.disabledSkillIds)) s.disabledSkillIds = [...patch.disabledSkillIds];
    if (patch.outputDirOverride !== undefined) {
      const cleanOut = String(patch.outputDirOverride || '').trim();
      s.outputDirOverride = cleanOut ? path.resolve(cleanOut) : '';
    }
    if (patch.imagePresetPrompt !== undefined) s.imagePresetPrompt = String(patch.imagePresetPrompt || '');
    if (patch.imagePresetEnabled !== undefined) s.imagePresetEnabled = Boolean(patch.imagePresetEnabled);
    if (patch.imagePresetPosition !== undefined) {
      s.imagePresetPosition = patch.imagePresetPosition === 'prefix' ? 'prefix' : 'suffix';
    }
    if (patch.disableGlobalImagePreset !== undefined) {
      s.disableGlobalImagePreset = Boolean(patch.disableGlobalImagePreset);
    }
    if (patch.pinned !== undefined) {
      s.pinned = Boolean(patch.pinned);
      s.pinnedAt = s.pinned ? Number(patch.pinnedAt) || Date.now() : 0;
    }
    if (patch.customSystemPrompt !== undefined) s.customSystemPrompt = String(patch.customSystemPrompt || '');
    const onlyPinChanged = Object.keys(patch).every((k) => k === 'pinned' || k === 'pinnedAt');
    if (!onlyPinChanged) {
      s.updatedAt = Date.now();
    }
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return s;
  }

  _samePath(a, b) {
    const na = path.resolve(String(a || '').trim());
    const nb = path.resolve(String(b || '').trim());
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
  }

  toggleWorkspacePin(dirPath) {
    const clean = String(dirPath || '').trim();
    if (!clean) return this.config;
    const resolved = path.resolve(clean);
    if (!Array.isArray(this.config.pinnedWorkspaces)) this.config.pinnedWorkspaces = [];
    const exists = this.config.pinnedWorkspaces.some((p) => this._samePath(p, resolved));
    if (exists) {
      this.config.pinnedWorkspaces = this.config.pinnedWorkspaces.filter(
        (p) => !this._samePath(p, resolved)
      );
    } else {
      this.config.pinnedWorkspaces.unshift(resolved);
    }
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  toggleWorkspaceCollapsed(dirPath, collapsed) {
    const clean = String(dirPath || '').trim();
    if (!clean) return this.config;
    const resolved = path.resolve(clean);
    if (!Array.isArray(this.config.collapsedWorkspaces)) this.config.collapsedWorkspaces = [];
    const exists = this.config.collapsedWorkspaces.some((p) => this._samePath(p, resolved));
    const shouldCollapse = collapsed !== undefined ? Boolean(collapsed) : !exists;
    if (shouldCollapse && !exists) {
      this.config.collapsedWorkspaces.push(resolved);
    } else if (!shouldCollapse && exists) {
      this.config.collapsedWorkspaces = this.config.collapsedWorkspaces.filter(
        (p) => !this._samePath(p, resolved)
      );
    }
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  addSavedWorkspace(dirPath) {
    const resolved = path.resolve(String(dirPath || '').trim());
    if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`工作区目录不存在或不是文件夹: ${dirPath}`);
    }
    if (!Array.isArray(this.config.savedWorkspaces)) this.config.savedWorkspaces = [];
    if (!this.config.savedWorkspaces.some((p) => this._samePath(p, resolved))) {
      this.config.savedWorkspaces.unshift(resolved);
      this._writeJsonAtomic(this.configPath, this.config);
    }
    return { dirPath: resolved, config: this.config };
  }

  removeSavedWorkspace(dirPath) {
    const clean = String(dirPath || '').trim();
    if (!clean) return this.config;
    const resolved = path.resolve(clean);
    this.config.savedWorkspaces = (this.config.savedWorkspaces || []).filter(
      (p) => !this._samePath(p, resolved)
    );
    this.config.pinnedWorkspaces = (this.config.pinnedWorkspaces || []).filter(
      (p) => !this._samePath(p, resolved)
    );
    this.config.collapsedWorkspaces = (this.config.collapsedWorkspaces || []).filter(
      (p) => !this._samePath(p, resolved)
    );
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  appendChatMessage(sessionId, msg) {
    const idx = this.chats.findIndex((c) => c.id === sessionId);
    if (idx === -1) throw new Error('对话会话不存在');
    const session = this.chats[idx];
    session.messages.push(msg);

    // Auto-name session from first user prompt
    if (
      msg.role === 'user' &&
      session.messages.filter((m) => m.role === 'user').length === 1 &&
      (session.title === '新对话生图' || session.title === '新对话')
    ) {
      const cleanTitle = String(msg.text || '图片改图对话')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 22);
      if (cleanTitle) session.title = cleanTitle;
    }

    session.updatedAt = Date.now();
    // Move active session to top of list
    if (idx > 0) {
      this.chats.splice(idx, 1);
      this.chats.unshift(session);
    }
    if (session.messages.length > 120) {
      session.messages = session.messages.slice(-120);
    }
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return session;
  }

  appendImagesToAssistantMessage(sessionId, messageId, newImages = []) {
    const s = this.chats.find((c) => c.id === sessionId);
    if (!s) throw new Error('对话会话不存在');
    const msg = (s.messages || []).find((m) => m.id === messageId && m.role === 'assistant');
    if (!msg) throw new Error('未找到对应的助手消息');
    if (!Array.isArray(msg.images)) msg.images = [];
    msg.images.push(...newImages);
    s.updatedAt = Date.now();
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return { session: s, message: msg };
  }

  removeImageFromAssistantMessage(sessionId, messageId, targetIndex) {
    const s = this.chats.find((c) => c.id === sessionId);
    if (!s) throw new Error('对话会话不存在');
    const msg = (s.messages || []).find((m) => m.id === messageId && m.role === 'assistant');
    if (!msg || !Array.isArray(msg.images)) return s;
    const idx = Number(targetIndex);
    if (idx >= 0 && idx < msg.images.length) {
      msg.images.splice(idx, 1);
      s.updatedAt = Date.now();
      this._writeJsonAtomic(this.chatsPath, this.chats);
    }
    return s;
  }

  saveImagePreset({ id, name, text, position = 'suffix' }) {
    const cleanName = String(name || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanName || !cleanText) {
      throw new Error('预设名称和提示词内容不能为空');
    }
    if (!Array.isArray(this.config.imagePresets)) this.config.imagePresets = [];

    const normName = cleanName.toLowerCase();
    const cleanId = id ? String(id).trim() : '';
    const byIdIdx = cleanId ? this.config.imagePresets.findIndex((p) => p.id === cleanId) : -1;
    const byNameIdx = this.config.imagePresets.findIndex(
      (p) => String(p.name || '').trim().toLowerCase() === normName
    );

    const targetIdx = byIdIdx >= 0 ? byIdIdx : byNameIdx;
    const isExisting = targetIdx >= 0;
    const presetId = isExisting
      ? this.config.imagePresets[targetIdx].id
      : cleanId || `preset-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

    const entry = {
      id: presetId,
      name: cleanName,
      text: cleanText,
      position: position === 'prefix' ? 'prefix' : 'suffix',
      updatedAt: Date.now()
    };

    if (isExisting) {
      this.config.imagePresets[targetIdx] = entry;
      // If renaming an existing preset to match another preset's name, deduplicate the other entry
      if (byIdIdx >= 0 && byNameIdx >= 0 && byNameIdx !== byIdIdx) {
        this.config.imagePresets.splice(byNameIdx, 1);
      }
    } else {
      this.config.imagePresets.unshift(entry);
    }

    this._writeJsonAtomic(this.configPath, this.config);
    return {
      preset: entry,
      config: this.config,
      overwritten: isExisting
    };
  }

  deleteImagePreset(presetId) {
    this.config.imagePresets = (this.config.imagePresets || []).filter((p) => p.id !== presetId);
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  truncateChatFromMessage(sessionId, messageId) {
    const s = this.chats.find((c) => c.id === sessionId);
    if (!s) return null;
    const mIdx = s.messages.findIndex((m) => m.id === messageId);
    if (mIdx !== -1) {
      s.messages = s.messages.slice(0, mIdx);
      s.updatedAt = Date.now();
      this._writeJsonAtomic(this.chatsPath, this.chats);
    }
    return s;
  }

  deleteChatSession(sessionId) {
    this.chats = this.chats.filter((c) => c.id !== sessionId);
    this._writeJsonAtomic(this.chatsPath, this.chats);
    return this.chats;
  }

  _writeJsonAtomic(filePath, data) {
    const tmpPath = `${filePath}.tmp`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  getConfig() {
    return this.config;
  }

  saveConfig(partialConfig) {
    this.config = {
      ...this.config,
      ...partialConfig
    };
    if (this.config.outputDir) {
      try {
        fs.mkdirSync(this.config.outputDir, { recursive: true });
      } catch (_) {}
    }
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  upsertStation(stationInput) {
    const normalizedUrl = normalizeBaseUrl(stationInput.url || '');
    if (!normalizedUrl) {
      throw new Error('站点地址 (URL) 不能为空');
    }
    if (!stationInput.key || !String(stationInput.key).trim()) {
      throw new Error('API Key 不能为空');
    }

    let hostLabel = normalizedUrl;
    try {
      hostLabel = new URL(normalizedUrl).host;
    } catch (_) {}

    const id = stationInput.id || `station-${crypto.randomUUID().slice(0, 8)}`;
    const existingIdx = this.config.stations.findIndex((s) => s.id === id);
    const existing = existingIdx >= 0 ? this.config.stations[existingIdx] : {};

    const station = {
      id,
      name: (stationInput.name || existing.name || hostLabel).trim(),
      url: normalizedUrl,
      key: String(stationInput.key).trim(),
      role: stationInput.role || existing.role || 'both',
      apiMode: stationInput.apiMode || existing.apiMode || 'images',
      chatProtocol: stationInput.chatProtocol || existing.chatProtocol || 'auto',
      customGenPath: (stationInput.customGenPath ?? existing.customGenPath ?? '').trim(),
      customEditPath: (stationInput.customEditPath ?? existing.customEditPath ?? '').trim(),
      timeoutSec: Math.max(15, Math.min(600, Number(stationInput.timeoutSec || existing.timeoutSec || 180))),
      defaultModel: stationInput.defaultModel !== undefined ? stationInput.defaultModel : (existing.defaultModel || 'gpt-image-1'),
      defaultChatModel:
        stationInput.defaultChatModel !== undefined
          ? String(stationInput.defaultChatModel || '').trim()
          : (existing.defaultChatModel || ''),
      supportsVision: stationInput.supportsVision || existing.supportsVision || 'auto',
      supportsTools: stationInput.supportsTools || existing.supportsTools || 'auto',
      cachedModels: Array.isArray(stationInput.cachedModels)
        ? stationInput.cachedModels
        : (existing.cachedModels || []),
      lastQuota: stationInput.lastQuota !== undefined ? stationInput.lastQuota : (existing.lastQuota || null),
      updatedAt: Date.now()
    };

    if (existingIdx >= 0) {
      this.config.stations[existingIdx] = station;
    } else {
      this.config.stations.push(station);
    }

    if (stationInput.setActive || !this.config.activeStationId) {
      this.config.activeStationId = station.id;
    }
    if (stationInput.setAsChatStation) {
      this.config.chatStationId = station.id;
      if (station.defaultChatModel) {
        this.config.defaultChatModel = station.defaultChatModel;
      }
    }

    this._writeJsonAtomic(this.configPath, this.config);
    return { station, config: this.config };
  }

  deleteStation(stationId) {
    if (this.config.stations.length <= 1) {
      throw new Error('至少需要保留一个站点配置');
    }
    this.config.stations = this.config.stations.filter((s) => s.id !== stationId);
    if (this.config.activeStationId === stationId) {
      this.config.activeStationId = this.config.stations[0].id;
    }
    if (this.config.chatStationId === stationId) {
      this.config.chatStationId = '';
    }
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  setActiveStation(stationId) {
    const found = this.config.stations.find((s) => s.id === stationId);
    if (!found) {
      throw new Error('未找到指定站点');
    }
    this.config.activeStationId = stationId;
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  setChatStation(stationId) {
    if (!stationId) {
      this.config.chatStationId = '';
      this._writeJsonAtomic(this.configPath, this.config);
      return this.config;
    }
    const found = this.config.stations.find((s) => s.id === stationId);
    if (!found) {
      throw new Error('未找到指定聊天站点');
    }
    this.config.chatStationId = stationId;
    if (found.defaultChatModel) {
      this.config.defaultChatModel = found.defaultChatModel;
    }
    this._writeJsonAtomic(this.configPath, this.config);
    return this.config;
  }

  getActiveStation() {
    return (
      this.config.stations.find((s) => s.id === this.config.activeStationId) ||
      this.config.stations[0]
    );
  }

  getChatStation() {
    if (this.config.chatStationId) {
      const found = this.config.stations.find((s) => s.id === this.config.chatStationId);
      if (found) return found;
    }
    return this.getActiveStation();
  }

  saveGeneratedImageBuffer(buffer, meta = {}) {
    const ext = detectImageExtension(buffer, meta.requestedFormat || 'png');
    const dateFolder = new Date().toISOString().slice(0, 10);
    const hasOverride = Boolean(meta.outputDirOverride && String(meta.outputDirOverride).trim());
    const outRoot = hasOverride
      ? path.resolve(String(meta.outputDirOverride).trim())
      : (this.config.outputDir || this.defaultOutputDir);
    const targetDir = hasOverride ? outRoot : path.join(outRoot, dateFolder);
    fs.mkdirSync(targetDir, { recursive: true });

    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19);
    const shortId = crypto.randomBytes(3).toString('hex');
    const safePromptSlug = String(meta.prompt || 'image')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 24) || 'image';

    const fileName = hasOverride
      ? `${dateFolder}_${ts}_${safePromptSlug}_${shortId}.${ext}`
      : `${ts}_${safePromptSlug}_${shortId}.${ext}`;
    const filePath = path.join(targetDir, fileName);
    fs.writeFileSync(filePath, buffer);

    const record = {
      id: `img-${Date.now()}-${shortId}`,
      filePath,
      fileName,
      ext,
      byteLength: buffer.length,
      createdAt: Date.now(),
      favorite: false,
      prompt: meta.prompt || '',
      revisedPrompt: meta.revisedPrompt || '',
      mode: meta.mode || 'generate',
      model: meta.model || '',
      stationId: meta.stationId || '',
      stationName: meta.stationName || '',
      sessionId: meta.sessionId || '',
      outputDir: outRoot,
      isWorkspaceRedirect: hasOverride,
      size: meta.size || 'auto',
      quality: meta.quality || 'default',
      background: meta.background || 'auto',
      elapsedMs: meta.elapsedMs || 0,
      paramsSnapshot: meta.paramsSnapshot || {}
    };

    this.history.unshift(record);
    if (this.history.length > 500) {
      this.history = this.history.slice(0, 500);
    }
    this._writeJsonAtomic(this.historyPath, this.history);
    return record;
  }

  getHistory() {
    // Filter or mark whether file still exists on disk
    return this.history.map((item) => ({
      ...item,
      exists: item.filePath ? fs.existsSync(item.filePath) : false
    }));
  }

  toggleFavorite(recordId) {
    const item = this.history.find((r) => r.id === recordId);
    if (!item) return null;
    item.favorite = !item.favorite;
    this._writeJsonAtomic(this.historyPath, this.history);
    return item;
  }

  deleteHistoryItem(recordId, deleteDiskFile = false) {
    const idx = this.history.findIndex((r) => r.id === recordId);
    if (idx === -1) return false;
    const [removed] = this.history.splice(idx, 1);
    if (deleteDiskFile && removed.filePath && fs.existsSync(removed.filePath)) {
      try {
        fs.unlinkSync(removed.filePath);
      } catch (_) {}
    }
    this._writeJsonAtomic(this.historyPath, this.history);
    return true;
  }

  clearHistory(deleteDiskFiles = false) {
    if (deleteDiskFiles) {
      for (const item of this.history) {
        if (!item.favorite && item.filePath && fs.existsSync(item.filePath)) {
          try {
            fs.unlinkSync(item.filePath);
          } catch (_) {}
        }
      }
    }
    // Keep favorited items safe!
    this.history = this.history.filter((item) => item.favorite);
    this._writeJsonAtomic(this.historyPath, this.history);
    return this.getHistory();
  }
}

module.exports = {
  StorageManager,
  parseChannelConnectionInput,
  normalizeBaseUrl,
  detectImageExtension,
  composePromptWithPreset
};
