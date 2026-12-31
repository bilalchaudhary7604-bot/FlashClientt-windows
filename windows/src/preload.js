const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("flashClient", Object.freeze({
  platform: process.platform,
  version: "1.0.0"
}));
