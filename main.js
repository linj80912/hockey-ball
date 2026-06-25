const { app, BrowserWindow } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');

let mainWindow;
let loadingWindow;

/*function createLoadingWindow() {
    loadingWindow = new BrowserWindow({
        width: 300,
        height: 200,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        resizable: false,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    loadingWindow.loadFile('loading.html');
}*/

function createMainWindow() {
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        },
        autoHideMenuBar: true
    });

    mainWindow.loadFile('index.html');
}

app.whenReady().then(() => {
    createMainWindow();
});

/*app.whenReady().then(() => {
    createLoadingWindow(); // 顯示載入畫面

    loadingWindow.webContents.once('dom-ready', () => {
        loadingWindow.webContents.executeJavaScript('updateLoadingText("正在檢查更新");');
    });

    autoUpdater.checkForUpdatesAndNotify(); // 檢查更新

    autoUpdater.on('checking-for-update', () => {
        loadingWindow.webContents.executeJavaScript('updateLoadingText("正在檢查更新");');
    });

    autoUpdater.on('update-available', () => {
        loadingWindow.webContents.executeJavaScript('updateLoadingText("發現新版本，正在下載更新");');
    });

    autoUpdater.on('update-not-available', () => {
        loadingWindow.webContents.executeJavaScript('updateLoadingText("正在啟動應用程式");');
        setTimeout(() => {
            loadingWindow.close(); // 關閉載入畫面
            createMainWindow(); // 創建主應用程式窗口
        }, 1000); // 增加延遲確保文字顯示一段時間後再切換窗口
    });

    autoUpdater.on('update-downloaded', () => {
        loadingWindow.webContents.executeJavaScript('updateLoadingText("下載完成，正在安裝更新");');
        setTimeout(() => {
            autoUpdater.quitAndInstall(); // 安裝更新並重啟應用程式
        }, 1000);
    });

    autoUpdater.on('error', (error) => {
        loadingWindow.webContents.executeJavaScript('updateLoadingText("更新過程中出現錯誤：" + "' + error.message + '");');
        setTimeout(() => {
            loadingWindow.close(); // 等待一會兒後關閉載入畫面
            createMainWindow(); // 創建主應用程式窗口
        }, 3000);
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createMainWindow();
        }
    });
});*/

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});