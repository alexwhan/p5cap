(This project is entirely LLM generated, use with caution)

# p5cap

A simple CLI for capturing deterministic screenshots of p5.js sketches at each Git commit and building a browsable gallery.

## Features
- Run your p5.js sketch headlessly and save a PNG/JPEG.
- Seed your sketch from the Git commit hash (or custom seed).
- Append details (hash, seed, timestamp, commit message) to a CSV manifest.
- Optional pre-commit hook for automatic captures.
- Static HTML gallery viewer.

## Install
Clone this repo and install dependencies:

```bash
npm install
```

Or install globally:

```bash
npm install -g <git-url-or-npm-package>
```

## Usage

### Initialise a project
Creates `sketch/`, `gallery/`, and `manifest.csv`:
```bash
npx p5cap init
```

### Capture manually
```bash
npx p5cap capture
```
Options:
```
--seed <s>       Override seed (default: commit hash)
--width <n>      Canvas width (default from config)
--height <n>     Canvas height
--delay <ms>     Wait fixed ms instead of using done signal
--type png|jpeg  Output format
--quality <1-100> JPEG quality
```

### Auto-capture on commit
```bash
npx p5cap install-hook
```
Adds a pre-commit hook that captures and stages the image + manifest.

## Gallery Viewer
- Open `site/index.html` in a browser (or host it with GitHub Pages).
- The viewer reads `manifest.csv` and `gallery/` to display images with commit/diff links.

## Config
Override defaults in `p5cap.config.json`:
```json
{
  "sketchDir": "sketch",
  "outDir": "gallery",
  "width": 1024,
  "height": 1024,
  "query": "seed",
  "doneSignal": "window.renderDone === true",
  "delayMs": 0
}
```

## Requirements
- Node.js 18+
- Chrome/Chromium installed (`puppeteer-core` uses it via `PUPPETEER_EXECUTABLE_PATH`)

## License
MIT

