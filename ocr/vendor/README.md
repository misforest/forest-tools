# vendor/ — 這些檔案是本站的命脈，不可刪、不可加進 .gitignore

站上不連任何外部網站（CDN 也不連），所有程式與辨識模型都放在這裡。
少一個檔案，工具就是壞的——而且錯誤只會在使用者真的丟檔案進去時才出現。

| 目錄 | 內容 | 版本／授權 | 來源 |
|---|---|---|---|
| `pdfjs/` | `pdf.min.js`、`pdf.worker.min.js`、`cmaps/`、`standard_fonts/` | pdf.js 3.11.174 / Apache-2.0 | npm `pdfjs-dist@3.11.174` |
| `tesseract/` | `tesseract.min.js`、`worker.min.js` | tesseract.js 5.1.1 / Apache-2.0 | npm `tesseract.js@5.1.1` |
| `tesseract/` | `tesseract-core-simd-lstm.wasm.js`、`tesseract-core-lstm.wasm.js` | tesseract.js-core 5.1.1 / Apache-2.0 | npm `tesseract.js-core@5.1.1` |
| `tessdata/` | `chi_tra.traineddata.gz`、`eng.traineddata.gz` | tessdata `4.0.0_best_int` / Apache-2.0 | npm `@tesseract.js-data/chi_tra`、`@tesseract.js-data/eng` |
| `ppocr/` | ONNX Runtime Web ＋ PP-OCRv4 中文辨識模型（約 25 MB） | MIT / Apache-2.0 | 見 `ppocr/README.md`。**選用**，使用者勾了才下載 |
| `fflate/` | `fflate.min.js`（UMD） | fflate 0.8.2 / MIT | npm `fflate@0.8.2` |
| `pdf-lib/` | `pdf-lib.min.js`（UMD） | pdf-lib 1.17.1 / MIT | npm `pdf-lib@1.17.1` |

## 幾個容易踩到的點

- **`cmaps/` 不可省**：中文 PDF 的文字層要靠它才抽得出字，少了就整份變成亂碼或空白，
  而且 pdf.js 只會在 console 印一行 warning，畫面上看起來「就是沒字」。
- **只放 `*-lstm` 的 core**：辨識模型用的是 `4.0.0_best_int`（純 LSTM），
  搭配 legacy core 沒有意義，只會多 7 MB。
- **`.wasm.js` 已經把 wasm 以 base64 內嵌**，所以不需要另外放 `.wasm`。
  （曾經一起放，結果是 5.7 MB 的死重量。）
- **SIMD 與非 SIMD 兩份都要留**：tesseract.js 會自己偵測瀏覽器支不支援 SIMD 再挑一份載，
  只留 SIMD 那份的話，舊瀏覽器會在載入時直接 404。

## 怎麼更新

```bash
npm pack pdfjs-dist@<版本> tesseract.js@<版本> tesseract.js-core@<版本> fflate@<版本>
npm pack @tesseract.js-data/chi_tra @tesseract.js-data/eng
# 解開後把對應檔案覆蓋進來，然後一定要跑過 npm test
```
