import { app, BrowserWindow, ipcMain, safeStorage, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Launcher, MicrosoftAuth } from "eml-lib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = "FlashClient";
const GAME_ROOT = path.join(app.getPath("appData"), ".flashclient");
const SESSION_FILE = path.join(app.getPath("userData"), "account.dat");

let mainWindow;
let microsoftAuth;
let account = null;
let activeLauncher = null;

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function safeAccount(value) {
  return value ? { uuid: value.uuid, name: value.name } : null;
}

function saveAccount(value) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Windows secure storage is unavailable. Sign-in session was not saved.");
  }
  const encrypted = safeStorage.encryptString(JSON.stringify(value));
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, encrypted);
}

function loadAccount() {
  if (!fs.existsSync(SESSION_FILE) || !safeStorage.isEncryptionAvailable()) return null;
  try {
    const raw = safeStorage.decryptString(fs.readFileSync(SESSION_FILE));
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function restoreSession() {
  const saved = loadAccount();
  if (!saved) return null;
  try {
    if (await microsoftAuth.validate(saved)) {
      account = saved;
      return safeAccount(account);
    }
    account = await microsoftAuth.refresh(saved);
    saveAccount(account);
    return safeAccount(account);
  } catch {
    account = null;
    return null;
  }
}

async function getVersions() {
  const response = await fetch("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
  if (!response.ok) throw new Error("Minecraft version list could not be downloaded.");
  const manifest = await response.json();
  return {
    latest: manifest.latest,
    versions: manifest.versions
      .filter(v => v.type === "release")
      .map(v => ({ id: v.id, type: v.type, releaseTime: v.releaseTime }))
  };
}

async function getLoaderVersions(gameVersion, loader) {
  const game = String(gameVersion || "").trim();
  if (!game) throw new Error("Select a Minecraft version first.");
  if (loader === "fabric" || loader === "quilt") {
    const base = loader === "fabric" ? "https://meta.fabricmc.net/v2" : "https://meta.quiltmc.org/v3";
    const response = await fetch(base + "/versions/loader/" + encodeURIComponent(game));
    if (!response.ok) throw new Error(loader + " versions are unavailable for Minecraft " + game);
    const rows = await response.json();
    return rows.map(row => row.loader.version).filter(Boolean);
  }
  if (loader === "forge") {
    const response = await fetch("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json");
    if (!response.ok) throw new Error("Forge version list is unavailable.");
    const data = await response.json();
    const prefix = game + "-";
    const versions = Object.entries(data.promos || {})
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => game + "-" + value);
    return [...new Set(versions)].reverse();
  }
  if (loader === "neoforge") {
    const response = await fetch("https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml");
    if (!response.ok) throw new Error("NeoForge version list is unavailable.");
    const xml = await response.text();
    const parts = game.replace(/^1\\./, "").split(".");
    const prefix = parts.slice(0, 2).join(".") + ".";
    return [...xml.matchAll(/<version>([^<]+)<\\/version>/g)]
      .map(match => match[1]).filter(version => version.startsWith(prefix)).reverse();
  }
  return [];
}

function registerIpc() {
  ipcMain.handle("flash:session", () => safeAccount(account));

  ipcMain.handle("flash:login", async () => {
    try {
      const result = await microsoftAuth.auth();
      account = result;
      saveAccount(account);
      return { success: true, account: safeAccount(account) };
    } catch (error) {
      return { success: false, error: error?.message || "Microsoft sign-in failed." };
    }
  });

  ipcMain.handle("flash:logout", () => {
    account = null;
    if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
    return { success: true };
  });

  ipcMain.handle("flash:versions", async () => {
    try { return { success: true, ...(await getVersions()) }; }
    catch (error) { return { success: false, error: error?.message || "Version list unavailable." }; }
  });

  ipcMain.handle("flash:loader-versions", async (_event, gameVersion, loader) => {
    try { return { success: true, versions: await getLoaderVersions(gameVersion, loader) }; }
    catch (error) { return { success: false, error: error?.message || "Loader versions unavailable." }; }
  });

  ipcMain.handle("flash:launch", async (_event, settings) => {
    if (!account) return { success: false, error: "Sign in with a Microsoft account that owns Minecraft: Java Edition first." };
    if (activeLauncher) return { success: false, error: "Minecraft is already starting or running." };

    const version = String(settings?.version || "").trim();
    const loader = String(settings?.loader || "vanilla").toLowerCase();
    const loaderVersion = String(settings?.loaderVersion || "").trim();
    const minRam = Number(settings?.minRam);
    const maxRam = Number(settings?.maxRam);

    if (!version) return { success: false, error: "Select a Minecraft version." };
    if (!["vanilla", "fabric", "forge", "neoforge", "quilt"].includes(loader)) {
      return { success: false, error: "Unsupported mod loader." };
    }
    if (loader !== "vanilla" && !loaderVersion) {
      return { success: false, error: "Enter the selected mod loader build version." };
    }
    if (!Number.isFinite(minRam) || !Number.isFinite(maxRam) || minRam < 512 || maxRam < minRam || maxRam > Math.floor(os.totalmem() / 1048576)) {
      return { success: false, error: "Invalid RAM allocation for this PC." };
    }

    try {
      const config = {
        root: "flashclient",
        account,
        storage: "shared",
        cleaning: { enabled: false },
        minecraft: {
          version,
          loader: loader === "vanilla" ? { loader: "vanilla" } : { loader, version: loaderVersion }
        },
        java: { install: "auto" },
        memory: { min: minRam, max: maxRam },
        window: { width: 1280, height: 720, fullscreen: Boolean(settings.fullscreen) }
      };

      activeLauncher = new Launcher(config);
      const eventNames = [
        "launch_compute_download", "launch_download", "download_progress", "download_error",
        "download_end", "launch_install_loader", "launch_copy_assets", "launch_extract_natives",
        "extract_progress", "extract_end", "copy_progress", "copy_end", "launch_patch_loader",
        "patch_progress", "patch_error", "patch_end", "launch_check_java", "java_info",
        "launch_clean", "clean_progress", "clean_end", "launch_launch", "launch_data",
        "launch_close", "launch_crash", "launch_debug", "download_end", "patch_debug"
      ];
      for (const eventName of eventNames) {
        activeLauncher.on(eventName, data => {
          send("flash:game-event", { event: eventName, data: data ?? null });
          if (eventName === "launch_close" || eventName === "launch_crash") activeLauncher = null;
        });
      }

      send("flash:status", { message: "Preparing Minecraft..." });
      void activeLauncher.launch().catch(error => {
        send("flash:error", { message: error?.message || "Minecraft launch failed." });
        activeLauncher = null;
      });
      return { success: true };
    } catch (error) {
      activeLauncher = null;
      return { success: false, error: error?.message || "Could not start Minecraft." };
    }
  });

  ipcMain.handle("flash:open-url", async (_event, url) => {
    if (typeof url !== "string" || !/^https:\/\//i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 850,
    minWidth: 1050,
    minHeight: 700,
    title: APP_NAME,
    backgroundColor: "#080d18",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.loadFile(path.join(__dirname, "index.html"));
}

app.whenReady().then(async () => {
  app.setName(APP_NAME);
  createWindow();
  microsoftAuth = new MicrosoftAuth(mainWindow);
  registerIpc();
  const restored = await restoreSession();
  send("flash:session-restored", restored);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
