const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sw', {
  call: (ch, ...args) => ipcRenderer.invoke(ch, ...args),
  on: (ch, fn) => {
    if (!['state', 'ui:newTask', 'ui:task', 'codeLogin'].includes(ch)) return () => {};
    const h = (_e, ...a) => fn(...a);
    ipcRenderer.on(ch, h);
    return () => ipcRenderer.removeListener(ch, h);
  },
});
