'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('composer', {
  platform: process.platform,
  info: call('compose:info'),
  source: call('compose:source'),
  attach: call('compose:attach'),
  drop: (files) => ipcRenderer.invoke('compose:drop', files.map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
  detach: call('compose:detach'),
  send: call('compose:send'),
  changed: (content) => ipcRenderer.send('compose:content', content),
  onProgress: (fn) => ipcRenderer.on('compose:progress', (_e, text) => fn(text)),
  onBusy: (fn) => ipcRenderer.on('compose:busy', (_e, on) => fn(on)),
  onFailed: (fn) => ipcRenderer.on('compose:failed', (_e, result) => fn(result)),
});
