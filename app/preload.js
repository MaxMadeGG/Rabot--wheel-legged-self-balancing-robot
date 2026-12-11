const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("rabotHost", {
  onPorts: (cb) => ipcRenderer.on("ports", (_e, ports) => cb(ports)),
  choosePort: (portId) => ipcRenderer.send("choose-port", portId),
});
