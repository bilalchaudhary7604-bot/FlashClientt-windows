const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("flashClient", Object.freeze({
  getSession: () => ipcRenderer.invoke("flash:session"),
  login: () => ipcRenderer.invoke("flash:login"),
  logout: () => ipcRenderer.invoke("flash:logout"),
  getVersions: () => ipcRenderer.invoke("flash:versions"),
  getLoaderVersions: (gameVersion, loader) => ipcRenderer.invoke("flash:loader-versions", gameVersion, loader),
  launch: settings => ipcRenderer.invoke("flash:launch", settings),
  openUrl: url => ipcRenderer.invoke("flash:open-url", url),
  on(channel, callback) {
    const allowed = new Set(["flash:status", "flash:error", "flash:game-event", "flash:session-restored"]);
    if (!allowed.has(channel) || typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
}));
