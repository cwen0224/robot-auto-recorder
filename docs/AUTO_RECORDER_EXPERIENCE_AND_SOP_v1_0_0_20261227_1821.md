# AUTO RECORDER — 無人看管 GAS 導唱多 Take 網頁錄音棚系統：開發經驗、架構契約與部署手冊 (v1.0.0)

- **版本**：`v1.0.0`（建立時間：`2026-12-27 18:21 +08:00`）  
- **規格唯一真理來源（SSOT）**：[GUIDE\_VOCAL\_GAS\_TELEPROMPTER\_SPEC\_V1.md](https://docs.google.com/document/d/1LllfxNZcHcYz5vXNZjnTOFPLUZlEfXaNqcKlPzSgcFA/edit)  
- **目標架構**：Google Apps Script (GAS V8) 無伺服器後端（`Code.gs` \+ `appsscript.json`）＋ 零外部相依深色錄音棚網頁前端（`Index.html`）

---

## 1\. 雲端硬碟固定資料夾與測試資料索引

| 用途 | 路徑 / 檔名 | Drive ID |
| :---- | :---- | :---- |
| 派工總根目錄 | `JSON DIRECTOR/guide_vocal_dispatch/` | `1pnA2J7ksUNNiKi4mqkKw9vEioKpfwCh9` |
| 待錄專案自動掃描 | `active/` | `1VKPRsRogYR6br0DTdPreACGqXLaLfUIi` |
| 完錄自動歸檔 | `done/` | `1N0c_VZO5aJOw0zhGriQz0a0QgQxlJk6C` |
| 各集錄音母帶總目錄 | `recordings/` | `1CgzPsCxSjTza8Zcz9dK7ShoEqdFMocoH` |
| CL1 真實派工單（15 段 / 465.824s） | `teleprompter_dispatch_CL1_Biological_Server_Rack_20261227_1800.json` | `1Pop-IpXH5uanc32ePiQ23ojpEIrdpdnG` |
| CL1 輸出資料夾 | `recordings/CL1_Biological_Server_Rack/` | `1QEnIVxfZwldLDmfF5L1LnUprW6ykMzzO` |
| CL1 整集導唱音檔（5.59 MB） | `mix_48k.mp3` | `1bPKbas7IfZLAaUjfowWQXYnWzksUUbof` |
| 派工單 Schema 範本 | `teleprompter_dispatch.template.json` | `1MlNlhkMLu6YaD3S0FonqIdfqeciJXj1P` |
| 回傳清單 Schema 範本 | `recording_manifest.template.json` | `1OTyS5gXTaAxn6zJsap7b6NazjJO5MES1` |

---

## 2\. 本次開發與實戰踩雷經驗總結（必讀）

### 經驗 1：規格書內文範例 vs. 雲端真實範本／CL1 實檔的 Schema 落差

實際讀取雲端 `teleprompter_dispatch.template.json`、`recording_manifest.template.json` 與 CL1 真實派工單後，發現與規格書 Markdown 內文範例有幾處關鍵差異：

- **派工單實際鍵名**：使用 `$schema: "teleprompter_dispatch.v1"`、`display_title`、`audio.guide_mix_drive_file_id`、`output.output_folder_id`、`segments[].lines[]`（非 `turns[]`），且 `lines[].line_id` 為混合型別（數字 `1..242` 與字串 `"BC01".."BC08"`）。  
- **無目標台詞段與零秒起音邊界**：CL1 共有 15 段，其中 **4 段**（`seg_07`/`10`/`12`/`14`）為 `has_target_speaker: false` 且 `first_target_relative_onset_sec: null`；`seg_08` 的 `first_target_relative_onset_sec` 為 `0.0`（不可使用 truthy 判斷，必須嚴格檢查 `typeof v === 'number' && !Number.isNaN(v)`）。  
- **超集相容策略**：後端產出的 `recording_manifest.json` 嚴格以 `recording_manifest.template.json` 為主體（`$schema`、`selected_take` 整數、`onset_offset_sec`、`trimmed_start_sec = max(0, onset_offset_sec - 0.05)`），並向下相容補齊規格書要求之 `episode_completed`、`audio_spec`、`take_id`、`starred`、`file_size_bytes` 與 `alignment` 物件；全檔零 `*Ms` 鍵、所有時間欄位統一 `_sec` 並保留 4 位小數。

### 經驗 2：GAS 音檔傳輸大小限制與分塊串流

- `mix_48k.mp3` 原始大小 `5.59 MB`（Base64 約 `7.46 MB`），較長集數可能超過 10–15 MB。  
- 透過 `getAudioFileMeta(fileId)` \+ `getAudioChunkBase64(fileId, offsetBytes, lengthBytes)` 以 **2 MiB 二進位區塊（\~2.67 MiB Base64）** 逐塊串流下載，前端組回 `Uint8Array` → `decodeAudioData` 快取一次即可零延遲鎖定 `[start_sec, end_sec]` 播音，同時適用於歷史 `.wav` Take 的重聽與疊播。  
- 前端編碼大型 48kHz/24-bit WAV（最高 55 秒 ≈ 7.92 MB）為 Base64 時，嚴禁使用 `String.fromCharCode(...uint8Array)`（會觸發呼叫堆疊溢位），已改採 `0x8000` 分塊轉換。

### 經驗 3：RMS \+ ZCR 純開頭波形對齊的兩大實務陷阱（獨立盲審攔截）

1. **中段進場（Mid-segment entry）**：CL1 的 `seg_02`（`8.374s`）、`seg_03`（`20.228s`）、`seg_06`（`27.958s`）目標主持人並非在段落 0 秒開口。搜尋窗必須錨定 `[max(0, expected - 0.5), min(dur, expected + maxLag + 1.5)]`，避免抓到前方搭檔串音或雜音。  
2. **短靜音窗雜訊門檻失效**：原本取搜尋窗第 15 百分位 RMS 當作背景雜訊地板，當人聲在 `0.35s`（佔 2.7s 搜尋窗不到 15%）或提早開口時，15 百分位會直接採樣到人聲本身（RMS \~0.14），導致門檻飆升至 `0.49` 而偵測失敗。修正為綜合全段／搜尋窗第 5 百分位與前 200ms 最低能量，並加上門檻上限保護（`noiseFloor > 0.04 ? 0.015 : min(max(noiseFloor * 3.5, 0.008), 0.06)`），經盲審驗證正負偏移皆精準落於 `±0.03s` 內。

### 經驗 4：瀏覽器 `AudioWorklet` 與 GAS 後端併發防呆（獨立盲審攔截）

- **`AudioWorklet` 單次註冊與釋放**：同一個 `AudioContext` 重複呼叫 `addModule` 註冊 `pcm-capture-processor` 會在 Take 2 起拋出 `NotSupportedError` 並降級。改用 `state.workletLoaded` 旗標確保只註冊一次，並於停止時送出 `'stop'` 訊息讓 `process()` 回傳 `false`、呼叫 `port.close()` 且斷開 `state.recSilentGain`，防止記憶體與節點洩漏。  
- **`loadProject()` 初建清單加鎖**：初次開啟專案建立 `recording_manifest.json` 必須包進 `LockService.getScriptLock()`，避免兩人同時開啟產生兩份同名清單檔。  
- **壞檔自動清理**：`uploadTake()` 寫入 Drive 後若 `createdFile.getSize() !== expectedSize`，先執行 `createdFile.setTrashed(true)` 清理殘檔再拋錯，確保前端指數退避重試（1s / 2s / 4s，最多 3 次）不會留下孤兒損毀檔。

---

## 3\. GAS Web App 部署與權限設定步驟

1. 前往 [Google Apps Script](https://script.google.com/) 建立新專案。  
2. 點選左側 **專案設定（齒輪）** → 勾選 **「在編輯器中顯示『appsscript.json』資訊清單檔案」**。  
3. 依序貼入本資料夾內的三個檔案：  
   - `appsscript.json`（覆蓋預設檔，鎖定 V8、`Asia/Taipei` 與 `https://www.googleapis.com/auth/drive`）  
   - `Code.gs`（覆蓋預設 `.gs` 檔）  
   - `Index.html`（點選 `+` → HTML，精準命名為 `Index`）  
4. 確認部署者帳號對 `active/`、`done/`、`recordings/` 及各集 `output_folder_id` 具備 **編輯者** 權限，對 `mix_48k.mp3` 具備 **檢視者** 權限。  
5. 點選右上角 **部署** → **新增部署作業** → 類型選 **網頁應用程式**：  
   - **執行身分**：`我（部署者帳號）`（`USER_DEPLOYING`）  
   - **誰可以存取**：依需求選 `僅限我自己` 或 `所有人`（`ANYONE_ANONYMOUS`，外部配音員免登入即可錄音）  
6. 完成 OAuth 授權（若出現未驗證提示，點 **進階** → **前往專案（不安全）** → 允許）即取得 Web App 網址。

---

## 4\. 本資料夾檔案清單

- `Code.gs`：GAS V8 後端（自動掃描、分塊串流、加鎖防覆蓋多 Take 上傳、位元組驗證與自動歸檔）  
- `Index.html`：前端無人看管答題式錄音棚（含 Canvas 同步後最新版）  
- `appsscript.json`：GAS 執行環境與 OAuth 權限清單  
- `test_suite.mjs`：17 項自動化單元與盲審回歸測試腳本（Node.js V8 17/17 PASS）  
- `AUTO_RECORDER_EXPERIENCE_AND_SOP_v1_0_0_20261227_1821.md`：本份開發經驗、契約與部署手冊