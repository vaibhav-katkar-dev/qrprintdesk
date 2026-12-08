const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (cfg) => ipcRenderer.invoke('save-config', cfg),
  getPrinters: () => ipcRenderer.invoke('get-printers'),
  flushSpooler: () => ipcRenderer.invoke('flush-spooler'),
  getSpoolerAudit: () => ipcRenderer.invoke('get-spooler-audit'),
  printJob: (jobData) => ipcRenderer.invoke('print-job', jobData),
  previewJob: (data) => ipcRenderer.invoke('preview-job', data),
  cacheJobFile: (data) => ipcRenderer.invoke('cache-job-file', data),
  clearDocCache: () => ipcRenderer.invoke('clear-doc-cache'),
  getDocCacheStats: () => ipcRenderer.invoke('get-doc-cache-stats'),
  mergeJobPreview: (data) => ipcRenderer.invoke('merge-job-preview', data),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  startGoogleAuth: (serverUrl) => ipcRenderer.invoke('start-google-auth', serverUrl),
  cancelGoogleAuth: () => ipcRenderer.invoke('cancel-google-auth'),
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close: () => ipcRenderer.send('window-close'),
  onJobEvent: (callback) => {
    ipcRenderer.on('job-event', (event, data) => callback(data));
  }
});
