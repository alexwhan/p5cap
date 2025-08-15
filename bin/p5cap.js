#!/usr/bin/env node
// bin/p5cap.js
import fs from "fs";
import path from "path";
import http from "http";
import handler from "serve-handler";
import { execSync } from "child_process";
import puppeteer from "puppeteer-core";

const CWD = process.cwd();
const MAX_DIMENSION = 8192;
const MAX_TIMEOUT = 60000;
const MIN_TIMEOUT = 200; // allow tiny delays

// Sensible defaults + tight-ish path policy (configurable)
const SECURITY_CONFIG = {
  allowedSketchDirs: ["sketch", "src", "public"],
  allowedOutDirs: ["out", "output", "captures", "images", "gallery"],
  maxPathDepth: 5
};

const defaultCfg = {
  width: 1024,
  height: 1024,
  deviceScaleFactor: 1,
  doneSignal: "window.renderDone === true",
  timeoutMs: 10000,
  delayMs: 0,                // if >0, wait fixed delay instead of doneSignal
  query: "seed",
  sketchDir: "sketch",
  outDir: "gallery",
  manifest: "manifest.csv",
  type: "png",               // png | jpeg
  jpegQuality: 90            // 1…100
};

// ---------- utils ----------

const die = (m, code = 1) => { console.error(`Error: ${m}`); process.exit(code); };
const ok  = (m) => console.log(m);

function sanitizeString(input, maxLength = 100) {
  if (typeof input !== "string") return "";
  return input.slice(0, maxLength).replace(/[^\w\-._]/g, "");
}

function validateNumeric(value, min, max, name) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`Invalid ${name}: must be between ${min} and ${max}`);
  }
  return num;
}

function validatePath(inputPath, allowedDirs, description) {
  if (!inputPath || typeof inputPath !== "string") {
    throw new Error(`Invalid ${description}: must be a non-empty string`);
  }
  const normalizedPath = path.normalize(inputPath).replace(/^\.\.(\/|\\)+/g, "");
  const resolvedPath = path.resolve(CWD, normalizedPath);
  if (!resolvedPath.startsWith(CWD)) {
    throw new Error(`Invalid ${description}: path must be within project directory`);
  }
  const relativePath = path.relative(CWD, resolvedPath);
  const topLevelDir = relativePath.split(path.sep)[0] || relativePath;
  if (!allowedDirs.includes(topLevelDir)) {
    throw new Error(`Invalid ${description}: must be under one of: ${allowedDirs.join(", ")}`);
  }
  const depth = relativePath.split(path.sep).filter(Boolean).length;
  if (depth > SECURITY_CONFIG.maxPathDepth) {
    throw new Error(`Invalid ${description}: path too deep (max ${SECURITY_CONFIG.maxPathDepth})`);
  }
  return resolvedPath;
}

function csvEscape(s) {
  return String(s).replace(/"/g, '""');
}

function arg(name, def = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i > -1 && i + 1 < process.argv.length) return sanitizeString(process.argv[i + 1], 200);
  return def;
}

function gitHash() {
  try {
    const hash = execSync("git rev-parse --short HEAD", { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return sanitizeString(hash, 10) || "nohash";
  } catch {
    return "nohash";
  }
}

function ensureHeader(file, header) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, header, { encoding: "utf8", mode: 0o644 });
}

function loadConfig() {
  let cfg = { ...defaultCfg };
  const userCfgPath = path.join(CWD, "p5cap.config.json");
  if (fs.existsSync(userCfgPath)) {
    try {
      const userCfg = JSON.parse(fs.readFileSync(userCfgPath, "utf8"));

      // Optional policy extension
      if (Array.isArray(userCfg.allowedSketchDirs)) SECURITY_CONFIG.allowedSketchDirs = [...new Set([...SECURITY_CONFIG.allowedSketchDirs, ...userCfg.allowedSketchDirs])];
      if (Array.isArray(userCfg.allowedOutDirs)) SECURITY_CONFIG.allowedOutDirs = [...new Set([...SECURITY_CONFIG.allowedOutDirs, ...userCfg.allowedOutDirs])];

      if (userCfg.width)               cfg.width = validateNumeric(userCfg.width, 1, MAX_DIMENSION, "width");
      if (userCfg.height)              cfg.height = validateNumeric(userCfg.height, 1, MAX_DIMENSION, "height");
      if (userCfg.deviceScaleFactor)   cfg.deviceScaleFactor = validateNumeric(userCfg.deviceScaleFactor, 0.1, 5, "deviceScaleFactor");
      if (userCfg.timeoutMs)           cfg.timeoutMs = validateNumeric(userCfg.timeoutMs, MIN_TIMEOUT, MAX_TIMEOUT, "timeoutMs");
      if (userCfg.delayMs !== undefined) cfg.delayMs = validateNumeric(userCfg.delayMs, 0, MAX_TIMEOUT, "delayMs");
      if (userCfg.query)               cfg.query = sanitizeString(userCfg.query, 50);
      if (userCfg.doneSignal && typeof userCfg.doneSignal === "string") cfg.doneSignal = userCfg.doneSignal.slice(0, 200);
      if (userCfg.type)                cfg.type = (String(userCfg.type).toLowerCase() === "jpeg") ? "jpeg" : "png";
      if (userCfg.jpegQuality)         cfg.jpegQuality = validateNumeric(userCfg.jpegQuality, 1, 100, "jpegQuality");

      if (userCfg.sketchDir) { validatePath(userCfg.sketchDir, SECURITY_CONFIG.allowedSketchDirs, "sketchDir"); cfg.sketchDir = userCfg.sketchDir; }
      if (userCfg.outDir)    { validatePath(userCfg.outDir,    SECURITY_CONFIG.allowedOutDirs,   "outDir");    cfg.outDir    = userCfg.outDir; }
      if (userCfg.manifest && typeof userCfg.manifest === "string") {
        cfg.manifest = sanitizeString(userCfg.manifest, 120);
        if (!cfg.manifest.endsWith(".csv")) cfg.manifest += ".csv";
      }
    } catch (e) { die(`Error loading config: ${e.message}`); }
  }
  return cfg;
}

// ---------- server & capture ----------

async function serve(dir, port = 5173) {
  const server = http.createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    handler(req, res, {
      public: dir,
      headers: [{ source: "**/*", headers: [{ key: "Cache-Control", value: "no-cache" }] }]
    });
  });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Server startup timeout")), 5000);
    server.once("listening", () => { clearTimeout(t); resolve(); });
    server.once("error", (e) => { clearTimeout(t); reject(e); });
    server.listen(port, "localhost");
  });

  return server;
}

async function captureOnce({ seed, outPath, width, height, deviceScaleFactor, doneSignal, delayMs, timeoutMs, sketchDir, queryKey, type, jpegQuality }) {
  const server = await serve(sketchDir, 5173);
  const exe = process.env.PUPPETEER_EXECUTABLE_PATH; 
	// Launch with conservative flags; no --disable-web-security
  const browser = await puppeteer.launch({
    executablePath = exe,
    headless: true,
    protocolTimeout: 30000,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
  });

  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(timeoutMs);

    await page.setViewport({
      width: Math.min(width, MAX_DIMENSION),
      height: Math.min(height, MAX_DIMENSION),
      deviceScaleFactor: Math.min(Math.max(deviceScaleFactor, 0.1), 5)
    });

    const url = new URL("http://localhost:5173/");
    url.searchParams.set(queryKey, seed);

    await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: 15000 });

    if (delayMs && delayMs > 0) {
      await page.waitForTimeout(Math.min(delayMs, MAX_TIMEOUT));
    } else if (doneSignal && doneSignal.length) {
      try {
        await page.waitForFunction(doneSignal, { timeout: Math.min(timeoutMs, MAX_TIMEOUT) });
      } catch (e) {
        console.warn(`Done signal timeout; proceeding: ${e.message}`);
      }
    } else {
      await page.waitForTimeout(Math.min(1000, timeoutMs));
    }

    const canvas = await page.$("canvas");
    if (!canvas) die("No <canvas> found. Ensure your sketch creates one.");

    await fs.promises.mkdir(path.dirname(outPath), { recursive: true, mode: 0o755 });

    const shotOpts = { path: outPath, type: type === "jpeg" ? "jpeg" : "png" };
    if (shotOpts.type === "jpeg") shotOpts.quality = jpegQuality;
    await canvas.screenshot(shotOpts);
  } finally {
    await browser.close();
    server.close();
  }
}

// ---------- commands ----------

async function runCapture() {
  const cfg = loadConfig();
  const hash = gitHash();
  const seed = (arg("seed", hash) || hash);
  const cleanSeed = sanitizeString(seed, 50) || hash;

  const width  = validateNumeric(arg("width")  ?? cfg.width,  1, MAX_DIMENSION, "width");
  const height = validateNumeric(arg("height") ?? cfg.height, 1, MAX_DIMENSION, "height");
  const dsf    = validateNumeric(arg("dsf")    ?? cfg.deviceScaleFactor, 0.1, 5, "deviceScaleFactor");
  const timeoutMs = validateNumeric(arg("timeout") ?? cfg.timeoutMs, MIN_TIMEOUT, MAX_TIMEOUT, "timeout");
  const delayMs   = validateNumeric(arg("delay")   ?? cfg.delayMs, 0, MAX_TIMEOUT, "delay");
  const queryKey  = sanitizeString(arg("query") ?? cfg.query, 50) || "seed";
  const type      = (arg("type") ?? cfg.type).toLowerCase() === "jpeg" ? "jpeg" : "png";
  const jpegQuality = validateNumeric(arg("quality") ?? cfg.jpegQuality, 1, 100, "quality");

  const sketchDir = validatePath(cfg.sketchDir, SECURITY_CONFIG.allowedSketchDirs, "sketch directory");
  const outDir    = validatePath(cfg.outDir,    SECURITY_CONFIG.allowedOutDirs,   "output directory");

  const baseName = cleanSeed === hash ? hash : `${hash}-${cleanSeed}`;
  const outFile  = `${baseName}.${type === "jpeg" ? "jpg" : "png"}`;
  const outPath  = path.join(outDir, outFile);

  const indexHtml = path.join(sketchDir, "index.html");
  if (!fs.existsSync(indexHtml)) die(`Missing ${path.relative(CWD, indexHtml)}. Create a p5 sketch there.`);

  await captureOnce({
    seed: cleanSeed,
    outPath,
    width,
    height,
    deviceScaleFactor: dsf,
    doneSignal: arg("done") || cfg.doneSignal,
    delayMs,
    timeoutMs,
    sketchDir,
    queryKey,
    type,
    jpegQuality
  });

  const manifestPath = path.join(CWD, cfg.manifest);
  ensureHeader(manifestPath, `hash,seed,params,filename,timestamp\n`);

  const relPath = path.relative(CWD, outPath).replace(/\\/g, "/");
  const line = [
    csvEscape(hash),
    csvEscape(cleanSeed),
    csvEscape(`seed=${cleanSeed}`),
    csvEscape(relPath),
    csvEscape(new Date().toISOString())
  ].map(s => `"${s}"`).join(",") + "\n";

  fs.appendFileSync(manifestPath, line, { encoding: "utf8" });
  ok(`Captured → ${outPath}`);
}

function runInit() {
  const cfg = loadConfig();

  try {
    const outDir = validatePath(cfg.outDir, SECURITY_CONFIG.allowedOutDirs, "output directory");
    fs.mkdirSync(outDir, { recursive: true, mode: 0o755 });

    const manifestPath = path.join(CWD, cfg.manifest);
    ensureHeader(manifestPath, "hash,seed,params,filename,timestamp\n");

    const sketchDir = validatePath(cfg.sketchDir, SECURITY_CONFIG.allowedSketchDirs, "sketch directory");
    const indexPath = path.join(sketchDir, "index.html");
    if (!fs.existsSync(indexPath)) {
      fs.mkdirSync(sketchDir, { recursive: true, mode: 0o755 });
      fs.writeFileSync(indexPath, `<!doctype html>
<html><head>
<meta charset="utf-8"/>
<title>p5 sketch</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<script src="https://cdn.jsdelivr.net/npm/p5@1/lib/p5.min.js"></script>
<script src="sketch.js"></script>
<style>html,body{margin:0;padding:0;overflow:hidden}</style>
</head><body></body></html>`, { encoding: "utf8", mode: 0o644 });

      fs.writeFileSync(path.join(sketchDir, "sketch.js"), `function getSeed(){
  const u=new URL(window.location.href);
  return u.searchParams.get("${cfg.query}")||"1234";
}
let seed;
function setup(){
  pixelDensity(1);
  createCanvas(${cfg.width}, ${cfg.height});
  seed=getSeed();
  randomSeed(parseInt(seed,36));
  noiseSeed(parseInt(seed,36));
  noLoop();
}
function draw(){
  background(250);
  for(let i=0;i<300;i++){
    fill(random(255),50); noStroke();
    circle(random(width),random(height),random(4,40));
  }
  window.renderDone=true;
}`, { encoding: "utf8", mode: 0o644 });
    }

    const pkgPath = path.join(CWD, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      pkg.scripts ||= {};
      pkg.scripts.capture ||= "p5cap capture";
      pkg.scripts["install-hook"] ||= "p5cap install-hook";
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", { encoding: "utf8" });
    }

    ok(`Initialised. Edit your sketch in ${cfg.sketchDir}/ and run: npm run capture`);
  } catch (e) {
    die(`Initialization failed: ${e.message}`);
  }
}

// Pre-commit hook (avoids infinite loops + keeps capture in same commit)
function runInstallHook() {
  const cfg = loadConfig();
  const hookPath = path.join(CWD, ".git", "hooks", "pre-commit");
  if (!fs.existsSync(path.dirname(hookPath))) die("Not a git repository (no .git folder).");

  const script = `#!/usr/bin/env bash
set -e
# Skip if no staged or unstaged changes (nothing to commit)
if git diff --quiet && git diff --cached --quiet; then
  exit 0
fi
echo "p5cap: capturing…"
if p5cap capture; then
  git add "${cfg.outDir}" "${cfg.manifest}"
else
  echo "p5cap: capture failed (continuing without image)."
fi
`;
  try {
    fs.writeFileSync(hookPath, script, { encoding: "utf8", mode: 0o755 });
    ok("Installed pre-commit hook for automatic captures.");
  } catch (e) {
    die(`Failed to install git hook: ${e.message}`);
  }
}

// ---------- CLI ----------

const cmd = process.argv[2] || "help";
switch (cmd) {
  case "capture":       runCapture().catch(e => die(e.message)); break;
  case "init":          runInit(); break;
  case "install-hook":  runInstallHook(); break;
  default:
    console.log(`p5cap <command>

Commands:
  init            Create output dir, manifest, stub sketch, add npm scripts
  capture         Render current sketch → image, append to manifest
  install-hook    Add a pre-commit hook to auto-capture

Options for capture:
  --seed <s>      Seed passed via ?${defaultCfg.query}= (default: git short hash)
  --width <n>     Canvas width (1-${MAX_DIMENSION}, default: ${defaultCfg.width})
  --height <n>    Canvas height (1-${MAX_DIMENSION}, default: ${defaultCfg.height})
  --dsf <n>       deviceScaleFactor (0.1-5, default: ${defaultCfg.deviceScaleFactor})
  --done <expr>   JS expression to wait for (default: '${defaultCfg.doneSignal}')
  --delay <ms>    Fixed delay instead of done signal (0-${MAX_TIMEOUT}, default: ${defaultCfg.delayMs})
  --timeout <ms>  Max wait for done/delay (${MIN_TIMEOUT}-${MAX_TIMEOUT}, default: ${defaultCfg.timeoutMs})
  --query <k>     URL param key for seed (default: '${defaultCfg.query}')
  --type <png|jpeg>     Output type (default: ${defaultCfg.type})
  --quality <1-100>     JPEG quality (default: ${defaultCfg.jpegQuality})

Security:
  - Sketch dir must be under: ${SECURITY_CONFIG.allowedSketchDirs.join(", ")}
  - Output dir must be under: ${SECURITY_CONFIG.allowedOutDirs.join(", ")}
  - All paths restricted to this repo; depth ≤ ${SECURITY_CONFIG.maxPathDepth}
`);
}
