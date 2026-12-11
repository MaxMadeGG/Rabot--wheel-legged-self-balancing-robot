// Rabot — PC app (Electron). The UI is web/index.html (shared with Android).
// Bluetooth: the paired robot is a COM port ("Standard Serial over Bluetooth
// link"); the page opens it with Web Serial, and we answer the port request
// by handing the port list to the page's own picker.
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");

let pendingPortCallback = null;

// The GPU process crashed on this laptop (blank window); a dashboard doesn't need it.
app.disableHardwareAcceleration();

function createWindow() {
  const win = new BrowserWindow({
    width: +process.env.RABOT_W || 1100, height: +process.env.RABOT_H || 760, minWidth: 320, minHeight: 360,
    backgroundColor: "#111418",
    title: "Rabot",
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });

  const ses = win.webContents.session;
  ses.on("select-serial-port", (event, portList, webContents, callback) => {
    event.preventDefault();
    pendingPortCallback = callback;
    webContents.send("ports", portList);
  });
  ses.setPermissionCheckHandler((wc, permission) => permission === "serial" || undefined);
  ses.setDevicePermissionHandler((details) => details.deviceType === "serial");

  win.loadFile(path.join(__dirname, "web", "index.html"));

  // dev: RABOT_SHOT=file.png -> save a screenshot of the page after 2 s
  if (process.env.RABOT_SHOT) {
    win.webContents.on("did-finish-load", () => setTimeout(async () => {
      // dev: RABOT_TEST=file.js -> run it in the page first (simulated robot etc.)
      if (process.env.RABOT_TEST) {
        const out = await win.webContents.executeJavaScript(require("fs").readFileSync(process.env.RABOT_TEST, "utf8"));
        if (out) console.log(String(out));
        await new Promise((r) => setTimeout(r, 500));
      }
      const img = await win.webContents.capturePage();
      require("fs").writeFileSync(process.env.RABOT_SHOT, img.toPNG());
    }, 2000));
  }
}

ipcMain.on("choose-port", (_e, portId) => {
  if (pendingPortCallback) pendingPortCallback(portId);
  pendingPortCallback = null;
});

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
