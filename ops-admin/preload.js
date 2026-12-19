const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("opsAdminShell", {
  retry: () => ipcRenderer.send("ops-admin:retry"),
  saveAuth: (user, pass, remember) => ipcRenderer.invoke("ops-admin:save-auth", { user, pass, remember }),
  forgetAuth: () => ipcRenderer.invoke("ops-admin:forget-auth")
});
