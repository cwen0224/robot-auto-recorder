# robot-auto-recorder (AUTO RECORDER — GAS 自動部署系統)

無人看管 Google Apps Script (GAS V8) 導唱多 Take 網頁錄音棚系統，已整合 **自動化測試** 與 **GitHub Actions + `clasp` 自動更新部署流程**。

每次推送至 `main` 分支時，GitHub Actions 會自動：
1. 執行 `tests/test_suite.mjs`（17 項語法、音訊編碼、對齊演算法與後端模擬回歸測試）。
2. 測試通過後，使用 `clasp push --force` 將 `src/` 程式碼同步至 Google Apps Script。
3. 若已設定 `GAS_DEPLOYMENT_ID`，會自動原地更新現有的 Web App 正式版部署（**網址維持不變**）。

---

## 目錄結構

```text
.
├── .github/workflows/
│   └── deploy-gas.yml       # 自動測試 + clasp 自動推送與部署 Workflow
├── src/                     # 實際推送至 GAS 的程式碼 (rootDir)
│   ├── appsscript.json      # GAS V8 環境、時區與 Drive OAuth 權限
│   ├── Code.gs              # GAS 後端主程式
│   └── Index.html           # 錄音棚網頁前端
├── tests/
│   └── test_suite.mjs       # 17 項自動化單元與盲審回歸測試
├── docs/
│   └── AUTO_RECORDER_EXPERIENCE_AND_SOP_v1_0_0_20261227_1821.md
├── .clasp.json.example      # 本機開發用範本
├── .claspignore             # 限制 clasp 僅上傳 src/ 內三個核心檔
└── package.json
```

---

## 首次啟用「自動更新 GAS」設定步驟（只需做一次）

### 步驟 1：開啟 Google Apps Script API
1. 使用部署 GAS 的 Google 帳號開啟 [Google Apps Script 設定頁](https://script.google.com/home/usersettings)。
2. 將 **Google Apps Script API** 切換為 **開啟（ON）**。

### 步驟 2：在本機登入 `clasp` 取得憑證
在你的電腦終端機執行：

```bash
git clone https://github.com/cwen0224/robot-auto-recorder.git
cd robot-auto-recorder
npm install
npm run clasp:login
```

瀏覽器會開啟 Google 授權視窗，登入並允許後，本機家目錄會產生 `~/.clasprc.json`（Windows 為 `C:\Users\<你的帳號>\.clasprc.json`）。

### 步驟 3：取得 GAS 的 `Script ID` 與 `Deployment ID`
1. **取得 `GAS_SCRIPT_ID`**：
   - 開啟你的 [Google Apps Script 專案](https://script.google.com/) → 左側 **專案設定（齒輪）** → 複製 **指令碼 ID（Script ID）**。
   - （若是全新專案，也可先在本機建立 `.clasp.json` 或直接在網頁端建立一個空白專案後複製 ID。）
2. **取得 `GAS_DEPLOYMENT_ID`**（強烈建議設定，讓正式版 `/exec` 網址自動更新且不換網址）：
   - 先在 GAS 編輯器完成一次手動部署（**部署 → 新增部署作業 → 網頁應用程式**，參考 `docs/AUTO_RECORDER_EXPERIENCE_AND_SOP_v1_0_0_20261227_1821.md` 第 3 節）。
   - 部署完成後，在 **部署 → 管理部署作業** 頁面複製該筆正式部署的 **部署作業 ID**（`AKfycb...` 開頭），或在本機執行：
     ```bash
     cp .clasp.json.example .clasp.json
     # 填入你的 scriptId 後執行：
     npm run clasp:deployments
     ```

### 步驟 4：將 3 個 Secret 填入 GitHub Repository
前往 GitHub Repository 的 **Settings → Secrets and variables → Actions → New repository secret**，新增以下項目：

| Secret 名稱 | 必填 | 內容說明 |
| :--- | :---: | :--- |
| `CLASPRC_JSON` | ✅ | 完整複製本機 `~/.clasprc.json` 檔案的所有 JSON 內容 |
| `GAS_SCRIPT_ID` | ✅ | GAS 專案的 **指令碼 ID** |
| `GAS_DEPLOYMENT_ID` | 選填（建議） | GAS Web App 的 **部署作業 ID**（`AKfycb...`）。若未填，只會推送到編輯器 HEAD，不會更新正式 `/exec` 網址 |

設定完成後，到 GitHub 的 **Actions** 分頁點選 **Test & Deploy GAS (AUTO RECORDER) → Run workflow** 即可立即觸發首次自動同步！

---

## 日常開發與本機指令

```bash
# 執行 17 項自動化測試
npm test

# （選用）本機直接推送到 GAS
npm run clasp:push

# （選用）查看目前 GAS 部署清單
npm run clasp:deployments
```

> ⚠️ **安全提醒**：`.clasp.json` 與 `.clasprc.json` 已加入 `.gitignore`，請勿將憑證檔案提交到 Git。
