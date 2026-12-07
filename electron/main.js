const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  clipboard,
  nativeImage,
  protocol,
  net
} = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const {
  StorageManager,
  parseChannelConnectionInput,
  normalizeBaseUrl,
  composePromptWithPreset
} = require('./storage');
const { syncStationInfo, generateImagesBatch, runConversationalTurn } = require('./apiService');
const { runAgentTurn, rerollChatMessageImages, buildPromptPreview } = require('./agentService');
const {
  classifyExtension,
  inspectFileMetadata,
  getWorkspaceTreeForUI,
  getMimeByExt
} = require('./workspaceService');
const { discoverSkillsForSession } = require('./skillsService');

// Register custom local-media:// protocol before app is ready for crisp, fast local gallery image loading
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'local-media',
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

let mainWindow = null;
let storage = null;
const activeTasks = new Map();

function createWindow() {
  const icoPath = path.join(__dirname, '..', 'assets', 'icon.ico');
  const pngPath = path.join(__dirname, '..', 'assets', 'icon.png');
  const iconPath = fs.existsSync(icoPath) ? icoPath : fs.existsSync(pngPath) ? pngPath : undefined;
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1040,
    minHeight: 700,
    frame: false,
    backgroundColor: '#0b0e14',
    title: 'GPT Image Studio',
    icon: iconPath,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers() {
  // Window controls
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });
  ipcMain.handle('window:maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('window:close', () => {
    mainWindow?.close();
  });

  // Config & Station management
  ipcMain.handle('config:get', () => {
    return {
      config: storage.getConfig(),
      history: storage.getHistory(),
      chats: storage.listChats()
    };
  });

  ipcMain.handle('config:save', (_event, partial) => {
    return storage.saveConfig(partial || {});
  });

  ipcMain.handle('station:parseImport', (_event, rawText) => {
    return parseChannelConnectionInput(rawText);
  });

  ipcMain.handle('station:upsert', (_event, stationInput) => {
    return storage.upsertStation(stationInput);
  });

  ipcMain.handle('station:delete', (_event, stationId) => {
    return storage.deleteStation(stationId);
  });

  ipcMain.handle('station:setActive', (_event, stationId) => {
    return storage.setActiveStation(stationId);
  });

  ipcMain.handle('station:setChatActive', (_event, stationId) => {
    return storage.setChatStation(stationId);
  });

  ipcMain.handle('station:sync', async (_event, payload) => {
    // payload can be { stationId } or a draft station { id?, url, key, ... }
    let targetStation = null;
    let savedStation = null;

    if (payload?.stationId) {
      savedStation = storage.getConfig().stations.find((s) => s.id === payload.stationId);
      targetStation = savedStation;
    }
    if (payload?.draft) {
      targetStation = {
        ...(savedStation || {}),
        ...payload.draft,
        url: normalizeBaseUrl(payload.draft.url || savedStation?.url || '')
      };
    }
    if (!targetStation) {
      targetStation = storage.getActiveStation();
      savedStation = targetStation;
    }

    const syncResult = await syncStationInfo(targetStation);

    // If syncing an already saved station, persist cachedModels & lastQuota automatically
    const existingSaved = storage
      .getConfig()
      .stations.find((s) => s.id === (targetStation.id || savedStation?.id));

    let updatedConfig = storage.getConfig();
    if (existingSaved && payload?.persist !== false) {
      const nextDefaultModel =
        syncResult.models.some((m) => m.id === existingSaved.defaultModel)
          ? existingSaved.defaultModel
          : syncResult.models.find((m) => m.isImage)?.id ||
            syncResult.models[0]?.id ||
            existingSaved.defaultModel;

      let savedHost = existingSaved.url;
      try {
        savedHost = new URL(existingSaved.url).host;
      } catch (_) {}

      const isAutoPoolTitle =
        existingSaved.name && existingSaved.name.includes('号池 (') && syncResult.systemName?.includes('号池 (');

      const nextName =
        ((!existingSaved.name || existingSaved.name === savedHost) && syncResult.systemName) ||
        isAutoPoolTitle
          ? `${syncResult.systemName} (${savedHost})`
          : existingSaved.name;

      const nextDefaultChatModel =
        existingSaved.defaultChatModel &&
        syncResult.models.some((m) => m.id === existingSaved.defaultChatModel)
          ? existingSaved.defaultChatModel
          : syncResult.recommendedChatModel || existingSaved.defaultChatModel || '';

      const res = storage.upsertStation({
        ...existingSaved,
        name: nextName,
        defaultModel: nextDefaultModel,
        defaultChatModel: nextDefaultChatModel,
        cachedModels: syncResult.models,
        lastQuota: syncResult.quota
      });
      updatedConfig = res.config;
    }

    return {
      syncResult,
      config: updatedConfig
    };
  });

  // Image Generation & Cancellation
  ipcMain.handle('image:generate', async (_event, { taskId, stationId, params }) => {
    const cfg = storage.getConfig();
    const station =
      cfg.stations.find((s) => s.id === stationId) || storage.getActiveStation();

    if (!station) {
      throw new Error('请先配置一个可用的中转站点');
    }

    // Save non-sensitive lastParams for convenience
    const {
      referenceImages: _ref,
      maskDataUrl: _mask,
      prompt: _prompt,
      ...persistableParams
    } = params || {};
    storage.saveConfig({
      lastParams: {
        ...cfg.lastParams,
        ...persistableParams
      }
    });

    const controller = new AbortController();
    if (taskId) {
      activeTasks.set(taskId, controller);
    }

    const rawStudioPrompt = String(params?.prompt || '').trim();
    const effectiveStudioPrompt = params?.skipPreset
      ? rawStudioPrompt
      : composePromptWithPreset(rawStudioPrompt, { config: cfg, includeGlobal: true });
    const effectiveParams = {
      ...params,
      prompt: effectiveStudioPrompt
    };

    try {
      const genResult = await generateImagesBatch({
        station,
        params: effectiveParams,
        requestedCount: Math.max(1, Math.min(8, Number(effectiveParams.n) || 1)),
        concurrency: 3,
        allowChatFallback: false,
        allowPartialOnCancel: false,
        externalSignal: controller.signal
      });

      const records = [];
      for (const item of genResult.buffers) {
        const rec = storage.saveGeneratedImageBuffer(item.buffer, {
          requestedFormat:
            params.output_format && params.output_format !== 'default'
              ? params.output_format
              : 'png',
          prompt: effectiveStudioPrompt,
          revisedPrompt: item.revisedPrompt || '',
          mode: params.mode || 'generate',
          model: params.model,
          stationId: station.id,
          stationName: station.name,
          size: genResult.resolvedSize,
          quality: params.quality || 'default',
          background: params.background || 'auto',
          elapsedMs: genResult.elapsedMs,
          paramsSnapshot: {
            ...persistableParams,
            rawPrompt: rawStudioPrompt,
            appliedPrompt: effectiveStudioPrompt,
            presetApplied: effectiveStudioPrompt !== rawStudioPrompt
          }
        });
        records.push({ ...rec, exists: true });
      }

      return {
        records,
        elapsedMs: genResult.elapsedMs,
        resolvedSize: genResult.resolvedSize
      };
    } finally {
      if (taskId) {
        activeTasks.delete(taskId);
      }
    }
  });

  ipcMain.handle('image:cancel', (_event, taskId) => {
    const ctrl = activeTasks.get(taskId);
    if (ctrl) {
      ctrl.abort();
      activeTasks.delete(taskId);
      return true;
    }
    return false;
  });

  // Web-style Multi-Turn Chat Sessions
  ipcMain.handle('chat:create', (_event, init) => {
    return storage.createChatSession(init || {});
  });

  ipcMain.handle('chat:updateMeta', (_event, { sessionId, patch }) => {
    return storage.updateChatSessionMeta(sessionId, patch || {});
  });

  ipcMain.handle('chat:delete', (_event, sessionId) => {
    return storage.deleteChatSession(sessionId);
  });

  ipcMain.handle('chat:sendMessage', async (_event, payload) => {
    const {
      taskId,
      sessionId,
      stationId,
      chatStationId,
      text,
      attachments = [],
      maskDataUrl = null,
      truncateFromMsgId = null,
      sessionPatch = null
    } = payload || {};

    const cfg = storage.getConfig();
    let session = storage.listChats().find((c) => c.id === sessionId);
    if (!session) {
      session = storage.createChatSession(sessionPatch || {});
    } else if (sessionPatch) {
      session = storage.updateChatSessionMeta(session.id, sessionPatch);
    }

    const imageStation =
      cfg.stations.find((s) => s.id === (stationId || session.imageStationId || cfg.activeStationId)) ||
      storage.getActiveStation();
    const chatStation =
      cfg.stations.find((s) => s.id === (chatStationId || session.chatStationId || cfg.chatStationId)) ||
      storage.getChatStation();

    const mode = session.chatMode || 'agent';
    if (mode === 'direct_image' && !imageStation) {
      throw new Error('请先配置一个可用的生图引擎中转站点');
    }
    if (mode === 'agent' && !chatStation) {
      throw new Error('请先在【站点与 API 设置】中配置可用的聊天模型中转站');
    }

    if (truncateFromMsgId) {
      storage.truncateChatFromMessage(session.id, truncateFromMsgId);
    }

    // Persist uploaded attachments (images, worldbooks, documents) into session folder & uploadedFiles index
    const savedAttachments = [];
    for (const att of attachments) {
      if (att.filePath && fs.existsSync(att.filePath)) {
        const upRes = storage.saveChatUploadedFile({
          sessionId: session.id,
          sourceFilePath: att.filePath,
          originalName: att.name || path.basename(att.filePath)
        });
        session = upRes.session;
        savedAttachments.push({
          filePath: upRes.fileRecord.filePath,
          name: upRes.fileRecord.name,
          kind: upRes.fileRecord.kind,
          ext: upRes.fileRecord.ext,
          sizeBytes: upRes.fileRecord.sizeBytes,
          entryCount: upRes.fileRecord.entryCount
        });
      } else if (att.dataUrl) {
        const upRes = storage.saveChatUploadedFile({
          sessionId: session.id,
          dataUrl: att.dataUrl,
          originalName: att.name || 'image.png'
        });
        session = upRes.session;
        savedAttachments.push({
          filePath: upRes.fileRecord.filePath,
          name: upRes.fileRecord.name,
          kind: upRes.fileRecord.kind,
          ext: upRes.fileRecord.ext,
          sizeBytes: upRes.fileRecord.sizeBytes,
          entryCount: upRes.fileRecord.entryCount
        });
      }
    }

    const userMsg = {
      id: `msg-${Date.now()}-u`,
      role: 'user',
      text: String(text || '').trim(),
      attachments: savedAttachments,
      hasMask: Boolean(maskDataUrl),
      createdAt: Date.now()
    };

    session = storage.appendChatMessage(session.id, userMsg);

    const controller = new AbortController();
    if (taskId) {
      activeTasks.set(taskId, controller);
    }

    const partialProgress = {
      startedAt: Date.now(),
      text: '',
      reasoning: '',
      toolSteps: [],
      images: [],
      galleryRecords: []
    };

    const recordStreamProgress = (prog) => {
      if (!prog || typeof prog !== 'object') return;
      if (prog.type === 'reasoning' && typeof prog.fullReasoning === 'string') {
        partialProgress.reasoning = prog.fullReasoning;
      } else if (prog.type === 'text' && typeof prog.fullText === 'string') {
        partialProgress.text = prog.fullText;
      } else if (prog.type === 'tool_start' && prog.step) {
        partialProgress.toolSteps.push({ ...prog.step });
      } else if (prog.type === 'tool_end' && prog.step) {
        const idx = partialProgress.toolSteps.findIndex((s) => s.id === prog.step.id);
        if (idx >= 0) partialProgress.toolSteps[idx] = { ...prog.step };
        else partialProgress.toolSteps.push({ ...prog.step });
      } else if (prog.type === 'image_generated') {
        if (Array.isArray(prog.images)) partialProgress.images.push(...prog.images);
        if (Array.isArray(prog.galleryRecords)) partialProgress.galleryRecords.push(...prog.galleryRecords);
      }
    };

    try {
      if (mode === 'agent') {
        const agentOut = await runAgentTurn({
          chatStation,
          imageStation,
          session,
          storage,
          currentUserMsg: userMsg,
          maskDataUrl,
          externalSignal: controller.signal,
          onStreamProgress: (prog) => {
            recordStreamProgress(prog);
            mainWindow?.webContents.send('chat:stream-progress', {
              taskId,
              sessionId: session.id,
              ...prog
            });
          }
        });

        const assistantMsg = {
          id: `msg-${Date.now()}-a`,
          role: 'assistant',
          mode: 'agent',
          text: agentOut.text || '',
          reasoning: agentOut.reasoning || '',
          toolSteps: agentOut.toolSteps || [],
          images: agentOut.images || [],
          model: agentOut.imageModel || session.model,
          chatModel: agentOut.chatModel || session.chatModel,
          stationName: agentOut.chatStationName || chatStation.name,
          imageStationName: agentOut.imageStationName || imageStation?.name || '',
          elapsedMs: agentOut.elapsedMs,
          createdAt: Date.now()
        };

        const updatedSession = storage.appendChatMessage(session.id, assistantMsg);
        return {
          ok: true,
          session: updatedSession,
          assistantMsg,
          galleryRecords: agentOut.galleryRecords || [],
          config: storage.getConfig()
        };
      }

      // Legacy Direct-Image Mode
      const rawDirectPrompt = String(userMsg.text || '').trim();
      const effectiveDirectPrompt = composePromptWithPreset(rawDirectPrompt, {
        session,
        config: cfg
      });
      const directImageAtts = savedAttachments.filter((a) => a.kind === 'image' || !a.kind);
      const imageOnlyMsg = {
        ...userMsg,
        text: effectiveDirectPrompt,
        attachments: directImageAtts
      };

      const turnOut = await runConversationalTurn({
        station: imageStation,
        session,
        currentUserMsg: imageOnlyMsg,
        maskDataUrl,
        externalSignal: controller.signal,
        onStreamProgress: (prog) => {
          mainWindow?.webContents.send('chat:stream-progress', {
            taskId,
            sessionId: session.id,
            ...prog
          });
        }
      });

      const galleryRecords = [];
      const assistantImages = [];

      for (const item of turnOut.items) {
        const rec = storage.saveGeneratedImageBuffer(item.buffer, {
          requestedFormat: 'png',
          prompt: effectiveDirectPrompt || '对话改图',
          revisedPrompt: item.revisedPrompt || '',
          mode: directImageAtts.length > 0 || session.messages.length > 1 ? 'edit' : 'generate',
          model: session.model,
          stationId: imageStation.id,
          stationName: imageStation.name,
          sessionId: session.id,
          outputDirOverride: session.outputDirOverride || '',
          size: turnOut.resolvedSize || 'auto',
          quality: 'auto',
          background: 'auto',
          elapsedMs: turnOut.elapsedMs,
          paramsSnapshot: {
            model: session.model,
            rawPrompt: rawDirectPrompt,
            appliedPrompt: effectiveDirectPrompt,
            presetApplied: effectiveDirectPrompt !== rawDirectPrompt
          }
        });
        galleryRecords.push({ ...rec, exists: true });
        assistantImages.push({
          recordId: rec.id,
          filePath: rec.filePath,
          virtualPath: `generated/${path.basename(rec.filePath)}`,
          genPrompt: rawDirectPrompt,
          appliedPrompt: effectiveDirectPrompt,
          model: session.model,
          stationName: imageStation.name,
          createdAt: Date.now(),
          remoteUrl: item.remoteUrl || '',
          genParams: {
            prompt: rawDirectPrompt,
            appliedPrompt: effectiveDirectPrompt,
            title: '',
            referenceImages: directImageAtts.map((a) => ({
              filePath: a.filePath,
              virtualPath: `uploads/${path.basename(a.filePath)}`,
              name: a.name || path.basename(a.filePath)
            })),
            size: turnOut.resolvedSize || '1024x1024',
            explicitSize: false,
            aspectRatio: session.aspectHint || 'auto',
            quality: 'auto',
            background: 'auto',
            n: 1,
            model: session.model,
            stationId: imageStation.id
          }
        });
      }

      const assistantMsg = {
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        mode: 'direct_image',
        text: turnOut.text || '',
        rawAssistantContent: turnOut.rawAssistantContent || '',
        images: assistantImages,
        model: session.model,
        stationName: imageStation.name,
        elapsedMs: turnOut.elapsedMs,
        createdAt: Date.now()
      };

      const updatedSession = storage.appendChatMessage(session.id, assistantMsg);

      return {
        ok: true,
        session: updatedSession,
        assistantMsg,
        galleryRecords
      };
    } catch (err) {
      const errMsg = String(err?.message || err || '未知错误');
      if (errMsg.includes('已取消') || err?.name === 'AbortError') {
        const finalizedSteps = partialProgress.toolSteps.map((st) =>
          st.status === 'running'
            ? { ...st, status: 'error', summary: String(st.summary || st.name).replace(/^正在执行/, '已停止') }
            : st
        );
        const stoppedAssistantMsg = {
          id: `msg-${Date.now()}-stop`,
          role: 'assistant',
          mode,
          isStopped: true,
          retryUserMsgId: userMsg.id,
          text: partialProgress.text || '',
          reasoning: partialProgress.reasoning || '',
          toolSteps: finalizedSteps,
          images: partialProgress.images,
          model: session.model || imageStation?.defaultModel || '',
          chatModel: mode === 'agent' ? (session.chatModel || chatStation?.defaultChatModel || '') : '',
          stationName: mode === 'agent' ? chatStation?.name : imageStation?.name,
          imageStationName: imageStation?.name || '',
          elapsedMs: Date.now() - partialProgress.startedAt,
          createdAt: Date.now()
        };
        const updatedSession = storage.appendChatMessage(session.id, stoppedAssistantMsg);
        return {
          ok: false,
          canceled: true,
          session: updatedSession,
          assistantMsg: stoppedAssistantMsg,
          galleryRecords: partialProgress.galleryRecords
        };
      }

      const errorAssistantMsg = {
        id: `msg-${Date.now()}-err`,
        role: 'assistant',
        isError: true,
        text: errMsg,
        retryUserMsgId: userMsg.id,
        model: mode === 'agent' ? (session.chatModel || chatStation?.defaultChatModel || '') : session.model,
        stationName: mode === 'agent' ? chatStation?.name : imageStation?.name,
        createdAt: Date.now()
      };
      const updatedSession = storage.appendChatMessage(session.id, errorAssistantMsg);
      return {
        ok: false,
        canceled: false,
        error: errMsg,
        session: updatedSession,
        galleryRecords: partialProgress.galleryRecords
      };
    } finally {
      if (taskId) {
        activeTasks.delete(taskId);
      }
    }
  });

  ipcMain.handle('chat:rerollImages', async (_event, payload) => {
    const {
      taskId,
      sessionId,
      messageId,
      targetImageIndex = null,
      count = 1,
      stationId,
      model,
      overridePrompt = ''
    } = payload || {};

    const cfg = storage.getConfig();
    const session = storage.listChats().find((c) => c.id === sessionId);
    if (!session) {
      throw new Error('对话会话不存在');
    }
    const targetMsg = (session.messages || []).find(
      (m) => m.id === messageId && m.role === 'assistant'
    );
    if (!targetMsg) {
      throw new Error('未找到对应的助手消息');
    }

    const imageStation =
      cfg.stations.find(
        (s) => s.id === (stationId || session.imageStationId || cfg.activeStationId)
      ) || storage.getActiveStation();
    if (!imageStation) {
      throw new Error('请先配置一个可用的生图引擎中转站点');
    }

    const controller = new AbortController();
    if (taskId) {
      activeTasks.set(taskId, controller);
    }

    try {
      const out = await rerollChatMessageImages({
        imageStation,
        imageModel: model || session.model || imageStation.defaultModel,
        session,
        storage,
        targetMsg,
        targetImageIndex,
        count,
        overridePrompt,
        externalSignal: controller.signal,
        onStreamProgress: (prog) => {
          mainWindow?.webContents.send('chat:stream-progress', {
            taskId,
            sessionId: session.id,
            messageId,
            ...prog
          });
        }
      });
      return out;
    } catch (err) {
      const errMsg = String(err?.message || err || '未知错误');
      const latestSession = storage.listChats().find((c) => c.id === sessionId) || session;
      if (errMsg.includes('已取消') || err?.name === 'AbortError') {
        return { ok: false, canceled: true, session: latestSession };
      }
      return { ok: false, canceled: false, error: errMsg, session: latestSession };
    } finally {
      if (taskId) {
        activeTasks.delete(taskId);
      }
    }
  });

  ipcMain.handle('chat:removeMessageImage', (_event, { sessionId, messageId, imageIndex }) => {
    return storage.removeImageFromAssistantMessage(sessionId, messageId, imageIndex);
  });

  ipcMain.handle('preset:save', (_event, payload) => {
    return storage.saveImagePreset(payload || {});
  });

  ipcMain.handle('preset:delete', (_event, presetId) => {
    return storage.deleteImagePreset(presetId);
  });

  ipcMain.handle('chat:previewPrompt', (_event, payload) => {
    const {
      studioMode = false,
      sessionId,
      stationId,
      chatStationId,
      draftText = '',
      draftAttachments = [],
      maskDataUrl = null,
      sessionOverrides = null,
      studioParams = null
    } = payload || {};

    const cfg = storage.getConfig();

    if (studioMode) {
      const sp = studioParams || {};
      const st =
        cfg.stations.find((s) => s.id === (stationId || cfg.activeStationId)) ||
        storage.getActiveStation();
      const rawPrompt = String(draftText || '').trim();
      const globalPreset = String(cfg.defaultImagePresetPrompt || '').trim();
      const useGlobal = sp.useGlobalPreset !== false;
      const finalPrompt = composePromptWithPreset(rawPrompt || '（请先在输入框填写画面描述）', {
        config: cfg,
        includeGlobal: useGlobal
      });
      return {
        mode: 'studio',
        imageStationName: st?.name || '未配置',
        imageModel: sp.model || st?.defaultModel || 'gpt-image-1',
        studioModeType: sp.mode || 'generate',
        size: sp.size || '1024x1024',
        quality: sp.quality || 'auto',
        n: Number(sp.n) || 1,
        referenceCount: Number(sp.referenceCount) || 0,
        hasMask: Boolean(sp.hasMask),
        hasDraftText: Boolean(rawPrompt),
        rawDraft: rawPrompt,
        imagePreset: {
          globalPreset,
          globalEnabled: useGlobal,
          sessionPreset: '',
          sessionEnabled: false,
          position: 'suffix',
          combinedPreset: useGlobal ? globalPreset : '',
          hasAnyPreset: Boolean(useGlobal && globalPreset),
          directFinalPrompt: finalPrompt,
          agentImageTemplate: finalPrompt
        },
        agentContext: null
      };
    }

    const baseSession =
      storage.listChats().find((c) => c.id === sessionId) ||
      storage.listChats()[0] || {
        id: 'preview-temp',
        title: '新对话',
        chatMode: 'agent',
        messages: [],
        workspaceDirs: [],
        uploadedFiles: []
      };

    const effectiveSession = sessionOverrides
      ? { ...baseSession, ...sessionOverrides }
      : baseSession;

    const imageStation =
      cfg.stations.find(
        (s) => s.id === (stationId || effectiveSession.imageStationId || cfg.activeStationId)
      ) || storage.getActiveStation();
    const chatStation =
      cfg.stations.find(
        (s) => s.id === (chatStationId || effectiveSession.chatStationId || cfg.chatStationId)
      ) || storage.getChatStation();

    return buildPromptPreview({
      chatStation,
      imageStation,
      session: effectiveSession,
      storage,
      draftText,
      draftAttachments,
      maskDataUrl
    });
  });

  // Gallery operations
  ipcMain.handle('gallery:toggleFavorite', (_event, recordId) => {
    return storage.toggleFavorite(recordId);
  });

  ipcMain.handle('gallery:delete', (_event, { recordId, deleteDiskFile }) => {
    return storage.deleteHistoryItem(recordId, Boolean(deleteDiskFile));
  });

  ipcMain.handle('gallery:clear', (_event, { deleteDiskFiles }) => {
    return storage.clearHistory(Boolean(deleteDiskFiles));
  });

  // File & Clipboard utilities
  ipcMain.handle('file:copyImageToClipboard', (_event, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('本地图片文件不存在');
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.svg') {
      const svgText = fs.readFileSync(filePath, 'utf8');
      clipboard.writeText(svgText);
      return { type: 'text', message: 'SVG 源码已复制到剪贴板' };
    }
    const img = nativeImage.createFromPath(filePath);
    if (img.isEmpty()) {
      // For WebP on some Windows builds where createFromPath might need buffer
      const buf = fs.readFileSync(filePath);
      const bufImg = nativeImage.createFromBuffer(buf);
      if (bufImg.isEmpty()) {
        throw new Error('当前图片格式暂不支持直接写入系统剪贴板，请使用【另存为】');
      }
      clipboard.writeImage(bufImg);
      return { type: 'image', message: '图片已复制到剪贴板' };
    }
    clipboard.writeImage(img);
    return { type: 'image', message: '图片已复制到剪贴板' };
  });

  ipcMain.handle('file:saveImageAs', async (_event, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('源图片文件不存在');
    }
    const defaultName = path.basename(filePath);
    const ext = path.extname(filePath).replace('.', '') || 'png';
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '另存图片',
      defaultPath: path.join(app.getPath('downloads'), defaultName),
      filters: [
        { name: `${ext.toUpperCase()} 图片`, extensions: [ext] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePath) {
      return { saved: false };
    }
    fs.copyFileSync(filePath, res.filePath);
    return { saved: true, targetPath: res.filePath };
  });

  ipcMain.handle('file:showInFolder', (_event, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    return false;
  });

  ipcMain.handle('file:openOutputDir', () => {
    const outDir = storage.getConfig().outputDir;
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      shell.openPath(outDir);
      return true;
    }
    return false;
  });

  ipcMain.handle('file:selectOutputDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择生图默认保存目录',
      defaultPath: storage.getConfig().outputDir,
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths?.[0]) {
      return null;
    }
    const chosen = res.filePaths[0];
    const updated = storage.saveConfig({ outputDir: chosen });
    return updated.outputDir;
  });

  ipcMain.handle('file:pickReferenceImages', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择参考图（支持多选，最多 16 张）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] }
      ]
    });
    if (res.canceled || !res.filePaths?.length) {
      return [];
    }
    return res.filePaths.slice(0, 16).map((fp) => {
      const buf = fs.readFileSync(fp);
      const mime = getMimeByExt(fp);
      return {
        name: path.basename(fp),
        filePath: fp,
        sizeBytes: buf.length,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`
      };
    });
  });

  ipcMain.handle('file:readImageAsDataUrl', (_event, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('图片文件不存在或已被移除');
    }
    const buf = fs.readFileSync(filePath);
    const mime = getMimeByExt(filePath);
    return {
      name: path.basename(filePath),
      filePath,
      sizeBytes: buf.length,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`
    };
  });

  ipcMain.handle('file:pickChatFiles', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '上传世界书、文档或参考图片（支持多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '全部支持文件（世界书 / 文档 / 图片）',
          extensions: [
            'json', 'jsonl', 'txt', 'md', 'markdown', 'docx', 'pdf', 'yaml', 'yml',
            'csv', 'tsv', 'xml', 'html', 'toml', 'js', 'ts', 'py',
            'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'
          ]
        },
        {
          name: '世界书与文档 (JSON / TXT / MD / DOCX / PDF / YAML)',
          extensions: ['json', 'jsonl', 'txt', 'md', 'markdown', 'docx', 'pdf', 'yaml', 'yml', 'csv', 'xml']
        },
        {
          name: '参考图片 (PNG / JPG / WEBP / GIF)',
          extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']
        }
      ]
    });
    if (res.canceled || !res.filePaths?.length) {
      return [];
    }
    return res.filePaths.slice(0, 24).map((fp) => {
      const meta = inspectFileMetadata(fp);
      if (meta.kind === 'image') {
        try {
          const img = nativeImage.createFromPath(fp);
          if (!img.isEmpty()) {
            const thumb = img.resize({ width: 240, quality: 'good' });
            meta.dataUrl = `data:image/jpeg;base64,${thumb.toJPEG(80).toString('base64')}`;
          }
        } catch (_) {}
      }
      return meta;
    });
  });

  ipcMain.handle('chat:uploadFiles', (_event, { sessionId, files = [] }) => {
    let session = storage.listChats().find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    const addedFiles = [];
    for (const f of files) {
      const out = storage.saveChatUploadedFile({
        sessionId,
        sourceFilePath: f.filePath || '',
        dataUrl: f.dataUrl || '',
        originalName: f.name || (f.filePath ? path.basename(f.filePath) : 'upload')
      });
      session = out.session;
      addedFiles.push(out.fileRecord);
    }
    return {
      session,
      addedFiles,
      tree: getWorkspaceTreeForUI(session, storage)
    };
  });

  ipcMain.handle('chat:removeUploadedFile', (_event, { sessionId, fileId }) => {
    const session = storage.removeChatUploadedFile(sessionId, fileId);
    return {
      session,
      tree: getWorkspaceTreeForUI(session, storage)
    };
  });

  ipcMain.handle('workspace:pickFolders', async (_event, { sessionId }) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '挂载本机工作区目录（Codex 模式，Agent 可检索与读取其中文件）',
      properties: ['openDirectory', 'multiSelections']
    });
    if (res.canceled || !res.filePaths?.length) {
      return null;
    }
    let session = storage.listChats().find((c) => c.id === sessionId);
    if (!session) throw new Error('对话会话不存在');
    for (const dirPath of res.filePaths) {
      session = storage.addChatWorkspaceDir(sessionId, dirPath);
    }
    return {
      session,
      tree: getWorkspaceTreeForUI(session, storage)
    };
  });

  ipcMain.handle('workspace:addFolderPath', (_event, { sessionId, dirPath }) => {
    const session = storage.addChatWorkspaceDir(sessionId, dirPath);
    return {
      session,
      tree: getWorkspaceTreeForUI(session, storage)
    };
  });

  ipcMain.handle('workspace:removeFolder', (_event, { sessionId, dirPath }) => {
    const prevSession = storage.listChats().find((c) => c.id === sessionId);
    const hadOverride = Boolean(prevSession?.outputDirOverride);
    const session = storage.removeChatWorkspaceDir(sessionId, dirPath);
    const resetOutputRedirect = hadOverride && !session.outputDirOverride;
    return {
      session,
      tree: getWorkspaceTreeForUI(session, storage),
      resetOutputRedirect
    };
  });

  ipcMain.handle('workspace:setOutputRedirect', async (_event, { sessionId, mode, dirPath = '' }) => {
    const existing = storage.listChats().find((c) => c.id === sessionId);
    if (!existing) throw new Error('对话会话不存在');

    let targetPath = '';
    if (mode === 'default') {
      targetPath = '';
    } else if (mode === 'workspace_outputs') {
      if (!dirPath) throw new Error('缺少工作区路径');
      targetPath = path.join(path.resolve(dirPath), 'outputs');
    } else if (mode === 'workspace_root') {
      if (!dirPath) throw new Error('缺少工作区路径');
      targetPath = path.resolve(dirPath);
    } else if (mode === 'pick_custom') {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择本会话图库重定向目录',
        defaultPath: dirPath || existing.workspaceDirs?.[0] || storage.getConfig().outputDir,
        properties: ['openDirectory', 'createDirectory']
      });
      if (res.canceled || !res.filePaths?.[0]) {
        return { canceled: true, session: existing, tree: getWorkspaceTreeForUI(existing, storage) };
      }
      targetPath = res.filePaths[0];
    } else if (dirPath) {
      targetPath = path.resolve(dirPath);
    }

    const session = storage.setChatOutputDir(sessionId, targetPath);
    return {
      canceled: false,
      session,
      outputDirOverride: session.outputDirOverride,
      tree: getWorkspaceTreeForUI(session, storage)
    };
  });

  ipcMain.handle('file:openDirPath', (_event, dirPath) => {
    if (!dirPath || typeof dirPath !== 'string') return false;
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    shell.openPath(resolved);
    return true;
  });

  // Agent Skills Management IPC
  ipcMain.handle('skills:listForSession', (_event, sessionId) => {
    const cfg = storage.getConfig();
    const session = storage.listChats().find((c) => c.id === sessionId) || null;
    const skills = session ? discoverSkillsForSession(session, cfg) : [];
    return {
      skills,
      globalSkillDirs: cfg.skillDirs || [],
      sessionSkillDirs: session?.skillDirs || []
    };
  });

  ipcMain.handle('skills:pickImportDir', async (_event, { scope = 'global', sessionId = '' }) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: scope === 'session' ? '导入本会话专属 Agent Skills 目录' : '导入全局 Agent Skills 目录（所有会话可用）',
      properties: ['openDirectory', 'multiSelections']
    });
    if (res.canceled || !res.filePaths?.length) {
      return { canceled: true };
    }
    let cfg = storage.getConfig();
    let session = storage.listChats().find((c) => c.id === sessionId) || null;
    for (const dp of res.filePaths) {
      if (scope === 'session' && session) {
        session = storage.addChatSkillDir(session.id, dp);
      } else {
        cfg = storage.addGlobalSkillDir(dp);
      }
    }
    const skills = session ? discoverSkillsForSession(session, cfg) : [];
    return {
      canceled: false,
      config: cfg,
      session,
      skills,
      globalSkillDirs: cfg.skillDirs || [],
      sessionSkillDirs: session?.skillDirs || []
    };
  });

  ipcMain.handle('skills:removeDir', (_event, { scope = 'global', sessionId = '', dirPath }) => {
    let cfg = storage.getConfig();
    let session = storage.listChats().find((c) => c.id === sessionId) || null;
    if (scope === 'session' && session) {
      session = storage.removeChatSkillDir(session.id, dirPath);
    } else {
      cfg = storage.removeGlobalSkillDir(dirPath);
    }
    const skills = session ? discoverSkillsForSession(session, cfg) : [];
    return {
      config: cfg,
      session,
      skills,
      globalSkillDirs: cfg.skillDirs || [],
      sessionSkillDirs: session?.skillDirs || []
    };
  });

  ipcMain.handle('skills:toggle', (_event, { sessionId, skillId, enabled }) => {
    const session = storage.toggleChatSkill(sessionId, skillId, Boolean(enabled));
    const cfg = storage.getConfig();
    return {
      session,
      skills: discoverSkillsForSession(session, cfg)
    };
  });

  ipcMain.handle('skills:openFile', (_event, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Skill 文件不存在');
    }
    const ext = path.extname(filePath).toLowerCase();
    if (!['.md', '.txt', '.json', '.yaml', '.yml'].includes(ext)) {
      throw new Error('仅允许打开文本类 Skill 文件');
    }
    shell.openPath(filePath);
    return true;
  });

  ipcMain.handle('workspace:getTree', (_event, sessionId) => {
    const session = storage.listChats().find((c) => c.id === sessionId);
    if (!session) {
      return { workspaces: [], uploadedFiles: [], generatedImages: [] };
    }
    return getWorkspaceTreeForUI(session, storage);
  });

  ipcMain.handle('workspace:openFolder', (_event, dirPath) => {
    if (dirPath && fs.existsSync(dirPath)) {
      shell.openPath(dirPath);
      return true;
    }
    return false;
  });

  ipcMain.handle('workspace:pickProjectDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '添加工作区项目文件夹到侧边栏',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths?.[0]) {
      return { canceled: true };
    }
    const out = storage.addSavedWorkspace(res.filePaths[0]);
    return { canceled: false, dirPath: out.dirPath, config: out.config };
  });

  ipcMain.handle('workspace:togglePin', (_event, dirPath) => {
    return storage.toggleWorkspacePin(dirPath);
  });

  ipcMain.handle('workspace:toggleCollapsed', (_event, { dirPath, collapsed }) => {
    return storage.toggleWorkspaceCollapsed(dirPath, collapsed);
  });

  ipcMain.handle('workspace:removeProject', (_event, dirPath) => {
    return storage.removeSavedWorkspace(dirPath);
  });

  ipcMain.handle('workspace:inspectDroppedPaths', (_event, { paths = [] }) => {
    const folders = [];
    const files = [];
    for (const p of paths) {
      if (!p || typeof p !== 'string' || !fs.existsSync(p)) continue;
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) {
          folders.push(path.resolve(p));
        } else if (st.isFile()) {
          const kind = classifyExtension(p);
          if (kind === 'other') continue;
          const meta = inspectFileMetadata(p);
          if (meta.kind === 'image') {
            try {
              const img = nativeImage.createFromPath(p);
              if (!img.isEmpty()) {
                const thumb = img.resize({ width: 240, quality: 'good' });
                meta.dataUrl = `data:image/jpeg;base64,${thumb.toJPEG(80).toString('base64')}`;
              }
            } catch (_) {}
          }
          files.push(meta);
        }
      } catch (_) {}
    }
    return { folders, files };
  });

  ipcMain.handle('shell:openExternal', (_event, targetUrl) => {
    if (typeof targetUrl === 'string' && /^https?:\/\//i.test(targetUrl)) {
      shell.openExternal(targetUrl);
      return true;
    }
    return false;
  });
}

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.agy.gptimagestudio');
  }
  // Handle local-media://img?path=... safely for fast local disk rendering
  protocol.handle('local-media', (request) => {
    try {
      const parsed = new URL(request.url);
      const filePath = parsed.searchParams.get('path');
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Not Found', { status: 404 });
      }
      const ext = path.extname(filePath).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp'].includes(ext)) {
        return new Response('Forbidden file type', { status: 403 });
      }
      return net.fetch(pathToFileURL(filePath).toString());
    } catch (e) {
      return new Response('Bad Request', { status: 400 });
    }
  });

  const projectRoot = path.resolve(__dirname, '..');
  storage = new StorageManager(app, projectRoot);

  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
