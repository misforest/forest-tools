# 公務好好用工具箱（林保署版）

以農業部林業及自然保育署視覺風格重新製作的公務工具箱，參考 [gongwu-calc.netlify.app](https://gongwu-calc.netlify.app) 的工具內容。所有運算都在使用者的瀏覽器內完成，不上傳、不蒐集資料。

網站：https://misforest.github.io/forest-tools/

## 工具

- **給與・人事**：日期期間計算、均俸（薪）試算、年終工作獎金、退休金試算（含兩時點比較）、休假・國旅卡（含教師兼行政、實務訓練期間）、健保・勞保、AF 比對
- **立法・法制**：條文對照表產生器（含制定案）、彙整各次提案及附表修正、研析意見歷次對照表、草案意見表產生器
- **轉檔・PDF**：PDF 切檔壓縮、決定書切案工具、掃描 PDF 轉 Word（本機 OCR，需在 GitHub Pages 版使用）
- **圖表**：圖表工具（10 種填表產生器＋153 張範本）、QR Code
- **立法・提案**：立法院提案下載器（需在 GitHub Pages 版使用，資料來自 v2.ly.govapi.tw；Word 以立法院原始檔名下載，建議檔名見索引 CSV）
- **立法・公報**：公報發言節錄器（依期間搜尋需在 GitHub Pages 版使用，資料來自 ly.govapi.tw；單份公報 .doc／.docx 兩版皆可）
- **會議**：雙語即時字幕（麥克風收音、中英雙語字幕；需在 GitHub Pages 版以電腦版 Chrome 開啟，語音辨識由 Chrome 送 Google 伺服器處理，翻譯在本機）、直播分頁錄音機（錄音需在 GitHub Pages 版以電腦版 Chrome／Edge 開啟；含 .webm 轉 .mp4）
- **其他**：彩球抽籤（個資遮罩）、面試計時器、擇日小工具、童軍繩結圖鑑、文王卦占卜、居家修繕教練

## 檔案結構

| 路徑 | 內容 |
|---|---|
| `index.html` | 工具箱主頁與大部分工具（單一檔案） |
| `cmaps.json` | PDF 中日韓字碼對照表（pdf.js CMap，用到才載入） |
| `dd/`、`data/diagrams.json` | 圖表工具程式與範本 |
| `ocr/` | 掃描 PDF 轉 Word（含 Tesseract、PaddleOCR 模型，約 50 MB；`ocr/vendor/README.md` 有各元件版本與授權） |
| `assets/` | 本署署徽（`forest-emblem.png` 原圖、`favicon-64.png`、`apple-touch-180.png`）；頁面內使用的是內嵌版本 |
| `life/` | 雙語即時字幕（captions.html）、擇日、文王卦、繩結、居家修繕（含 three.js 與 3D 模型） |

上方主選單依使用者在自己裝置上開啟各工具的次數排序，紀錄只存在該瀏覽器的 localStorage（`forestMenuUse`），頁尾可重設。

純靜態網站，不需建置；用任何靜態主機（或 GitHub Pages）開啟 `index.html` 即可。

## 第三方元件與來源

- 圖表範本：[cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design)（MIT License・Cathryn Lavery）
- 圖表工具、擇日、文王卦、童軍繩結、居家修繕、公報發言節錄器、立法院提案下載器、掃描 PDF 轉 Word：程式取自 gongwu-calc 系列網站（diagram-design.pages.dev、lookagoodday.pages.dev、wen-wang-gua.pages.dev、scout-rope.pages.dev、easyfix-8tn.pages.dev），調整配色與嵌入方式
- 文字辨識：[Tesseract.js](https://tesseract.projectnaptha.com/) 5.1.1 與 tessdata（Apache-2.0）、[ONNX Runtime Web](https://onnxruntime.ai/)（MIT）、[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) 辨識模型（Apache-2.0）、[fflate](https://github.com/101arrowz/fflate)（MIT）
- [three.js](https://threejs.org/)（MIT）、[rough.js](https://roughjs.com/)（MIT）
- CDN 載入：[pdf.js](https://mozilla.github.io/pdf.js/)（Apache-2.0，CMap 檔亦取自 pdf.js 發行版）、[pdf-lib](https://pdf-lib.js.org/)（MIT）、[JSZip](https://stuk.github.io/jszip/)（MIT/GPLv3）、[SheetJS](https://sheetjs.com/)（Apache-2.0）、[jsPDF](https://github.com/parallax/jsPDF)（MIT）、[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)（MIT）

## 署徽

署徽取自[本署署徽介紹頁](https://www.forest.gov.tw/0004551)，版權屬農業部林業及自然保育署。

## 免責

各工具計算結果僅供參考，實際以主管機關核定為準。
