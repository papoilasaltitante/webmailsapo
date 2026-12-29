'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('correio', {
  state: call('state'),
  sync: call('sync'),
  openFolder: call('folder:open'),
  setOrder: call('folder:order'),
  search: call('search'),
  body: call('message:body'),
  saveAttachments: call('attachments:save'),
  revealSaved: call('attachments:reveal'),
  setRead: call('message:read'),
  remove: call('message:remove'),
  reportSpam: call('message:spam'),
  openWebmail: call('webmail:open'),
  login: call('login'),
  compose: call('compose:open'),
  settings: call('settings:read'),
  changeSettings: call('settings:change'),
  saveCredentials: call('credentials:save'),
  forgetCredentials: call('credentials:forget'),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onToast: (fn) => ipcRenderer.on('toast', (_e, text) => fn(text)),
  onCommand: (fn) => ipcRenderer.on('command', (_e, name) => fn(name)),
  onOpenMessage: (fn) => ipcRenderer.on('open-message', (_e, folder, id) => fn(folder, id)),
});
