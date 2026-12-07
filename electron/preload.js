const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('studioAPI', {
  getPathForFile: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file) || '';
      }
    } catch (_) {}
    return file?.path || '';
  },
  // Window controls
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),

  // Config & Station Settings
  getConfigAndHistory: () => ipcRenderer.invoke('config:get'),
  saveConfig: (partial) => ipcRenderer.invoke('config:save', partial),
  parseStationImport: (rawText) => ipcRenderer.invoke('station:parseImport', rawText),
  upsertStation: (stationInput) => ipcRenderer.invoke('station:upsert', stationInput),
  deleteStation: (stationId) => ipcRenderer.invoke('station:delete', stationId),
  setActiveStation: (stationId) => ipcRenderer.invoke('station:setActive', stationId),
  setChatStation: (stationId) => ipcRenderer.invoke('station:setChatActive', stationId),
  syncStation: (payload) => ipcRenderer.invoke('station:sync', payload),

  // Image Generation
  generateImages: (payload) => ipcRenderer.invoke('image:generate', payload),
  cancelGeneration: (taskId) => ipcRenderer.invoke('image:cancel', taskId),

  // Multi-Turn Conversational Studio
  createChat: (init) => ipcRenderer.invoke('chat:create', init),
  updateChatMeta: (sessionId, patch) =>
    ipcRenderer.invoke('chat:updateMeta', { sessionId, patch }),
  deleteChat: (sessionId) => ipcRenderer.invoke('chat:delete', sessionId),
  sendChatMessage: (payload) => ipcRenderer.invoke('chat:sendMessage', payload),
  rerollChatImages: (payload) => ipcRenderer.invoke('chat:rerollImages', payload),
  removeChatMessageImage: (sessionId, messageId, imageIndex) =>
    ipcRenderer.invoke('chat:removeMessageImage', { sessionId, messageId, imageIndex }),
  saveImagePreset: (payload) => ipcRenderer.invoke('preset:save', payload),
  deleteImagePreset: (presetId) => ipcRenderer.invoke('preset:delete', presetId),
  previewChatPrompt: (payload) => ipcRenderer.invoke('chat:previewPrompt', payload),
  onChatStreamProgress: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('chat:stream-progress', handler);
    return () => ipcRenderer.removeListener('chat:stream-progress', handler);
  },

  // Gallery
  toggleFavorite: (recordId) => ipcRenderer.invoke('gallery:toggleFavorite', recordId),
  deleteGalleryItem: (recordId, deleteDiskFile) =>
    ipcRenderer.invoke('gallery:delete', { recordId, deleteDiskFile }),
  clearGallery: (deleteDiskFiles) =>
    ipcRenderer.invoke('gallery:clear', { deleteDiskFiles }),

  // Files & Clipboard
  copyImageToClipboard: (filePath) => ipcRenderer.invoke('file:copyImageToClipboard', filePath),
  saveImageAs: (filePath) => ipcRenderer.invoke('file:saveImageAs', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('file:showInFolder', filePath),
  openOutputDir: () => ipcRenderer.invoke('file:openOutputDir'),
  selectOutputDir: () => ipcRenderer.invoke('file:selectOutputDir'),
  pickReferenceImages: () => ipcRenderer.invoke('file:pickReferenceImages'),
  pickChatFiles: () => ipcRenderer.invoke('file:pickChatFiles'),
  uploadChatFiles: (payload) => ipcRenderer.invoke('chat:uploadFiles', payload),
  removeChatUploadedFile: (sessionId, fileId) =>
    ipcRenderer.invoke('chat:removeUploadedFile', { sessionId, fileId }),
  pickWorkspaceFolders: (sessionId) => ipcRenderer.invoke('workspace:pickFolders', { sessionId }),
  addWorkspaceFolderPath: (sessionId, dirPath) =>
    ipcRenderer.invoke('workspace:addFolderPath', { sessionId, dirPath }),
  removeWorkspaceFolder: (sessionId, dirPath) =>
    ipcRenderer.invoke('workspace:removeFolder', { sessionId, dirPath }),
  getWorkspaceTree: (sessionId) => ipcRenderer.invoke('workspace:getTree', sessionId),
  openWorkspaceFolder: (dirPath) => ipcRenderer.invoke('workspace:openFolder', dirPath),
  pickWorkspaceProjectDir: () => ipcRenderer.invoke('workspace:pickProjectDir'),
  toggleWorkspacePin: (dirPath) => ipcRenderer.invoke('workspace:togglePin', dirPath),
  toggleWorkspaceCollapsed: (dirPath, collapsed) =>
    ipcRenderer.invoke('workspace:toggleCollapsed', { dirPath, collapsed }),
  removeWorkspaceProject: (dirPath) => ipcRenderer.invoke('workspace:removeProject', dirPath),
  setSessionOutputRedirect: (payload) => ipcRenderer.invoke('workspace:setOutputRedirect', payload),
  openDirPath: (dirPath) => ipcRenderer.invoke('file:openDirPath', dirPath),
  listSessionSkills: (sessionId) => ipcRenderer.invoke('skills:listForSession', sessionId),
  pickImportSkillDirs: (scope, sessionId) =>
    ipcRenderer.invoke('skills:pickImportDir', { scope, sessionId }),
  removeSkillDir: (scope, sessionId, dirPath) =>
    ipcRenderer.invoke('skills:removeDir', { scope, sessionId, dirPath }),
  toggleSessionSkill: (sessionId, skillId, enabled) =>
    ipcRenderer.invoke('skills:toggle', { sessionId, skillId, enabled }),
  openSkillFile: (filePath) => ipcRenderer.invoke('skills:openFile', filePath),
  inspectDroppedPaths: (paths) => ipcRenderer.invoke('workspace:inspectDroppedPaths', { paths }),
  readImageAsDataUrl: (filePath) => ipcRenderer.invoke('file:readImageAsDataUrl', filePath),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url)
});
