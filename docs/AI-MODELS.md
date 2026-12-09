# AI product recognition: models, scoring, benchmark

When a barcode is unknown (not in this count, earlier counts or the reference data) the person can photograph the
package. The photo goes to a **local** vision model in Ollama on this PC. Nothing is sent to the internet, and the
photo is **never stored**: it lives in memory for the length of one request (see "Privacy" below).

On a phone the photo comes from the phone's own camera (`<input type="file" accept="image/*" capture="environment">`),
the same way as the barcode photo scan, so it works on plain `http://` too.

## How a photo becomes a name

1. The browser shrinks the photo to about 1024 px (JPEG, 150-400 KB, EXIF rotation applied) and uploads it to
   `POST /api/ai/recognize` (multipart field `image`, optional `barcode`). Limit 5 MB, JPEG/PNG/WebP only (declared type
   **and** magic bytes).
2. The server calls Ollama `POST /api/chat` with a **JSON schema** (`format`) so the model must answer
   `{ name, brand, type, size, visibleText, selfConfidence }`, a Hebrew + English prompt, `keep_alive: 30m` (the model
   stays in memory) and a timeout of `ai.timeoutMs` (default 60 s). The prompt forbids placeholders ("Not specified")
   and any script other than Hebrew, English and digits.
3. **Score**, in this order (`modules/ai/scoring.ts`, `service.ts`):
   - `0.6 × selfConfidence + 0.4 × checks`. The model's own rating is **never trusted alone**. The checks the server can
     verify: the words of the name appear in the text the model says it read (0.50), a brand was found (0.25), a size with a
     number was found (0.25).
   - **Placeholders are a FAIL**: an empty, too long, "Not specified" / "N/A" / "unknown" / "לא ידוע" / "לא צוין" name scores 0 and
     is never prefilled, whatever the model says about itself. A placeholder brand or size counts as missing.
   - **Unexpected scripts cost 0.2** (Cyrillic, Greek, CJK, Thai... in the name, brand, size or text). Arabic is tolerated only
     in the text the model says it read (bilingual packaging), never in the name, brand or size. A name, brand or size in a foreign
     script is dropped, not prefilled.
   - **A match in the reference table adds `0.3 × similarity`** (capped at 1). The name is fuzzy-matched against the local
     reference table (`ctx.reference.searchByName`, fuzzy similarity from `nameSimilarity`): at **0.72 or more** the brand and size
     are filled in; at **0.8 or more** the reference's proper Hebrew name replaces the model's wording. A reference
     **shelf price is only ever a hint**; the price field is never prefilled.
4. **Level** from the settings `ai.highThreshold` (default 0.8) and `ai.lowThreshold` (default 0.4):
   - **HIGH**: the name prefills the form, editable.
   - **LOW**: the form is prefilled too, with "the app is not sure: confirm or correct".
   - **FAIL**: nothing is prefilled, the person types the name (also when Ollama is off, slow, or answers garbage).
5. An **AI_RECOGNITION** audit event stores the suggestion, score, level, model, latency and the reference similarity. When the
   product is then created, its **PRODUCT_CREATE** event's `meta.ai` has `{ eventId, suggestedName, acceptedName, level }`, so the
   real acceptance rate can be measured from the audit log.

### Warm-up ("AI is warming up")

A cold load of the model into the GPU can take **minutes** on this PC (measured: over 180 s the first time), which is longer
than any request should wait. So:

- The server **loads the model at start** (one empty `/api/generate` call with `keep_alive: 30m`, when AI is enabled and
  Ollama answers). It runs in the background and never delays or fails the start-up.
- While the model is not in memory (`/api/ps` does not list it), `POST /api/ai/recognize` does **not** send the photo: it answers
  immediately `FAIL` with `failReason: "WARMING_UP"`, and the unknown-product sheet shows "Photo recognition is warming up
  (the first time takes a few minutes). You can type the product name meanwhile." and re-checks every 5 s until the model is loaded.
- `GET /api/ai/status` has `loaded` (the model is in memory) and `warmingUp` (a load is in progress); asking while the
  model is not loaded also starts the load. After 30 minutes without photos Ollama unloads the model and the next photo warms it again.

## Settings

| Setting (AppSetting) | Default | Meaning |
|---|---|---|
| `ai.enabled` | true | Off: no photo step, no call to Ollama, no warm-up |
| `ai.model` | (env `OLLAMA_MODEL`, `qwen2.5vl:3b`) | An owner-set value wins over the environment |
| `ai.highThreshold` / `ai.lowThreshold` | 0.8 / 0.4 | Score limits for HIGH and LOW |
| `ai.timeoutMs` | 60000 | Time allowed for one recognition (the model is warm by then) |

`OLLAMA_URL` (default `http://127.0.0.1:11434`) stays configurable, so a stronger machine can be used later.

## This PC (RTX 3060 Laptop 6 GB): what was measured

`qwen2.5vl:3b`, Ollama 0.40.21. Two independent measurements, with two different pictures, through the real code.

**Speed and memory**

| | Session A (a rendered milk carton, 1024 px) | Orchestrator (800 x 600 snack label) |
|---|---|---|
| Memory | 2.8 GB, **100% on the GPU** | 2.8 GB, **100% on the GPU** |
| First call after the model was unloaded | 5 to 16 s | **over 180 s** (the first load ever, from disk) |
| Warm calls | **1.4 to 1.6 s** | **2.8 s** (1116 prompt tokens, 67 output tokens) |

Plan for the slow case: the first load after a PC restart, and after an unload, can be minutes. That is why the server loads the
model at start, keeps it 30 minutes, and the UI says "warming up" instead of failing.

**Hebrew accuracy: the 3B model is weak**

The orchestrator's test label showed Hebrew "אסם" / "במבה", English "BAMBA peanut snack" and Hebrew "80 גרם". The 3B model answered:

| Field | Answer | Verdict |
|---|---|---|
| name | "BAMBA peanut snack" | Right words, but the English line only; no Hebrew name |
| brand | "BAMBA" | Wrong: the maker is Osem (אסם), the product is Bamba |
| size | "80 грам" | **Hebrew written in Cyrillic**: wrong script, wrong text |
| selfConfidence | 1 | **Wildly overconfident** |

On a **blank picture** it answered "Not specified" in every field with selfConfidence 0.95.

What this means, and what the code does about it:

1. A small model's own rating is worthless (1.0 on a wrong answer, 0.95 on nothing): `selfConfidence` is only 60% of the score,
   and the rest comes from checks the server runs itself.
2. Placeholders ("Not specified", "unknown", empty) are a FAIL.
3. Letters from an unexpected script (the Cyrillic "грам") cost 0.2.
4. The **reference table is the real source of the Hebrew name and the brand**: when the model's name matches an entry it adds
   `0.3 × similarity` and its proper name replaces the model's wording. Photo recognition is therefore best at *finding* a product
   the reference data already knows, and only a **starting point to correct** for products it does not know.

Expect the 3B model to read **English and numbers well and Hebrew packaging poorly**. Prefer the barcode (reference data) over
the photo whenever there is a barcode, and always let a person confirm.

A larger model should read Hebrew better, but `qwen2.5vl:7b` does not fit in 6 GB of video memory: part of it runs on the CPU
and every call gets slower. **How much slower, and how much better, is not measured yet.** Run the benchmark below with real
products and decide.

## `npm run ai:benchmark`

```powershell
npm run ai:benchmark -- --dir C:\photos\products --labels C:\photos\products\labels.csv --models qwen2.5vl:3b,qwen2.5vl:7b
```

The 3B-against-7B comparison is the one to run first: `ollama pull qwen2.5vl:7b` once (the script never downloads), then the
line above. Add `gemma3:4b` or `qwen3-vl:4b` to compare more.

| Option | Meaning |
|---|---|
| `--dir` | Folder with the photos (`.jpg`, `.png`, `.webp`). Use photos about 1024 px wide, as the app sends them |
| `--labels` | CSV with the header `file,name_he,name_en`; either name may be empty, not both |
| `--models` | Comma list. Default: `qwen2.5vl:3b, gemma3:4b, qwen3-vl:4b, qwen2.5vl:7b`. A model that is not pulled is skipped |
| `--url` | Ollama address (default `OLLAMA_URL`) |
| `--timeout` | Milliseconds per photo (default 90000) |
| `--no-warmup` | Skip the uncounted first call that loads the model |
| `--out` | Where to write the results (default `<DATA_DIR>/benchmarks`) |

`labels.csv`:

```csv
file,name_he,name_en
milk.jpg,חלב תנובה 3%,Tnuva milk 3%
cola.jpg,,Coca-Cola Zero 330ml
tahini.jpg,טחינה גולמית אל ארז,
bamba.jpg,במבה אסם,Osem Bamba
```

It uses **the app's own prompt, schema and scoring**, unloads the previous model before each candidate (so the memory
number belongs to one model), and reports per model, as a Markdown table and CSV (`ai-benchmark-<time>.md`, `.csv`, and
`-photos.csv` with one row per photo):

- **Accuracy**: share of photos whose answer matches the label at fuzzy similarity 0.72 or more (`nameSimilarity`:
  the better of a character-bigram Dice score and a word F1, Hebrew final letters and niqqud folded). **Hebrew** / **English** are the
  photos that have a label in that language; a photo labelled in both counts a right answer in either. This is the number that
  separates the 3B from the 7B on Hebrew packaging.
- **JSON failures**: replies that were not the requested JSON. **Errors**: timeouts and connection failures.
- **p50 / p95** latency per photo (after the warm-up); **First call** = the warm-up, which includes loading the model.
- **VRAM** and **Off GPU**: from `/api/ps` (what `ollama ps` prints). Off GPU above 0% means the model does not fit in
  6 GB and part of it runs on the CPU: expected for `qwen2.5vl:7b`, and what the slowdown comparison is for.
- A **threshold calibration** table per model: for each score limit, how many answers it would accept (coverage) and
  how many of those are right (precision). Choose `ai.highThreshold` where precision is high enough for the shop (for
  example 95%), and `ai.lowThreshold` where LOW answers are still worth showing.

Pick the model by accuracy first (Hebrew column), then by p50 (a person waits for it) and Off GPU. The benchmark does not apply the
reference-table boost (it measures the model alone), so the app does better than the table when the product is in the reference data.
`gemma3:4b` has no Hebrew-specific training emphasis and may lag on Hebrew packaging; `qwen3-vl` small variants only if your Ollama has them.

## Privacy (what is and is not stored)

- The upload uses multer **memory storage**: no temp file, no upload folder, nothing under `DATA_DIR`. The buffer is
  encoded for Ollama and dropped when the request ends.
- The database has no column that can hold image bytes; the audit event stores only the photo's **size**.
- `apps/server/test/ai-no-image.test.ts` proves this: a photo with a unique marker goes through accepted, failed,
  rejected and too-big uploads, then neither `DATA_DIR`, the OS temp folder, the database file nor any audit row contains it.
- The barcode **photo scan** is decoded in the browser; that photo never leaves the phone.
- Ollama itself runs locally; its own logs are not used by the app.
