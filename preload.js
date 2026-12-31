const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  call: (ch, arg) => ipcRenderer.invoke(ch, arg),
  on: (ch, fn) => {
    const listener = (_, d) => fn(d);
    ipcRenderer.on(ch, listener);
    return () => ipcRenderer.removeListener(ch, listener);
  },
});