// Lets the address window hand back what was typed, and nothing else.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('yakk', { done: (url) => ipcRenderer.send('cloud-url', url === null ? null : String(url)) });
