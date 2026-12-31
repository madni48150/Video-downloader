const express = require("express");
const cors = require("cors");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const app = express();
// Railway runs behind a reverse proxy; trust forwarded HTTPS protocol.
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 8080);
const FILE_TTL_MS = 30 * 60 * 1000;
const MAX_FILE_SIZE_BYTES = Number(process.env.MAX_FILE_SIZE_MB || 1024) * 1024 * 1024;
const MAX_DOWNLOAD_MS = Number(process.env.MAX_DOWNLOAD_SECONDS || 240) * 1000;
const tempDir = path.join(os.tmpdir(), "downloader-master");
fs.mkdirSync(tempDir, { recursive: true });
const files = new Map();

app.use(cors({
  origin: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map(s => s.trim())
    : true,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type"]
}));
app.use(express.json({ limit: "32kb" }));

function validUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch { return false; }
}

function runYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        child.kill("SIGKILL");
        reject(new Error("Request timed out. Please try again."));
      }
    }, timeoutMs);

    child.stdout.on("data", b => {
      stdout += b.toString();
      if (stdout.length > 8 * 1024 * 1024 && !done) {
        done = true; child.kill("SIGKILL"); clearTimeout(timer);
        reject(new Error("Video information response was too large."));
      }
    });
    child.stderr.on("data", b => {
      stderr += b.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on("error", () => {
      if (done) return;
      done = true; clearTimeout(timer);
      reject(new Error("yt-dlp is missing. Check the Railway Docker build."));
    });
    child.on("close", code => {
      if (done) return;
      done = true; clearTimeout(timer);
      code === 0 ? resolve({ stdout, stderr }) :
        reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
    });
  });
}

function safeMessage(err) {
  const s = String(err?.message || err);
  if (/private|login|sign in|authentication|cookies/i.test(s))
    return "This video is private or requires sign-in. Private access is not bypassed.";
  if (/unsupported url/i.test(s))
    return "This link is not supported by the installed yt-dlp version.";
  if (/unavailable|removed|blocked|geo|region/i.test(s))
    return "The video is unavailable to this server. Check that the link is public and accessible.";
  return s.slice(0, 500);
}

app.get("/", (_req, res) => res.json({
  ok: true, service: "Downloader Master Gateway", status: "online",
  endpoints: ["/health", "/api/info", "/api/download", "/api/file/:id"]
}));
app.get("/health", (_req, res) => res.json({ ok: true, status: "online" }));

app.post("/api/info", async (req, res) => {
  const url = req.body?.url;
  if (!validUrl(url)) return res.status(400).json({
    ok: false, error: { code: "invalidUrl", message: "Enter a valid HTTP or HTTPS video link." }
  });
  try {
    const result = await runYtDlp([
      "--dump-single-json", "--no-warnings", "--no-playlist",
      "--skip-download", "--js-runtimes", "node", url
    ], 120000);
    const info = JSON.parse(result.stdout);
    const formats = (info.formats || []).filter(f => f.format_id).map(f => ({
      id: String(f.format_id),
      ext: f.ext || "",
      resolution: f.resolution || (f.height ? `${f.height}p` : "unknown"),
      height: f.height || null,
      filesize: f.filesize || f.filesize_approx || null,
      // Keep both camelCase and yt-dlp's lowercase names for frontend compatibility.
      vCodec: f.vcodec === "none" ? "none" : (f.vcodec || ""),
      aCodec: f.acodec === "none" ? "none" : (f.acodec || ""),
      vcodec: f.vcodec === "none" ? "none" : (f.vcodec || ""),
      acodec: f.acodec === "none" ? "none" : (f.acodec || ""),
      format_id: String(f.format_id),
      formatNote: f.format_note || ""
    }));
    res.json({ ok: true, data: {
      title: info.title || "Video",
      thumbnailUrl: info.thumbnail || null,
      duration: info.duration || null,
      formats
    }});
  } catch (err) {
    res.status(422).json({ ok: false, error: {
      code: "fetchFailed", message: safeMessage(err)
    }});
  }
});

app.post("/api/download", async (req, res) => {
  const url = req.body?.url;
  const format = req.body?.format;
  if (!validUrl(url)) return res.status(400).json({
    ok: false, error: { code: "invalidUrl", message: "Enter a valid HTTP or HTTPS video link." }
  });
  const formatId = format == null || format === "" ? "best" : String(format);
  if (!/^[A-Za-z0-9._,+/-]{1,100}$/.test(formatId)) return res.status(400).json({
    ok: false, error: { code: "invalidFormat", message: "Invalid format selection." }
  });

  const id = crypto.randomUUID();
  const output = path.join(tempDir, `${id}.%(ext)s`);
  try {
    await runYtDlp([
      "--no-warnings", "--no-playlist", "--no-part",
      "--restrict-filenames", "--js-runtimes", "node", "-f", formatId,
      "--no-overwrites",
      "-o", output, url
    ], MAX_DOWNLOAD_MS);

    const match = fs.readdirSync(tempDir).find(n => n.startsWith(id + "."));
    if (!match) throw new Error("Download finished but no output file was created.");
    const filePath = path.join(tempDir, match);
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_SIZE_BYTES) {
      try { fs.unlinkSync(filePath); } catch {}
      throw new Error("The generated file is empty or exceeds the server size limit.");
    }
    files.set(id, {
      path: filePath,
      name: `download${path.extname(match) || ".mp4"}`,
      expiresAt: Date.now() + FILE_TTL_MS
    });
    res.json({
      ok: true,
      url: `${(process.env.PUBLIC_BASE_URL || ("https://" + req.get("host"))).replace(/\/$/, "")}/api/file/${id}`,
      expiresInSeconds: FILE_TTL_MS / 1000
    });
  } catch (err) {
    res.status(422).json({ ok: false, error: {
      code: "downloadFailed", message: safeMessage(err)
    }});
  }
});

app.get("/api/file/:id", (req, res) => {
  const item = files.get(req.params.id);
  if (!item || item.expiresAt < Date.now() || !fs.existsSync(item.path)) {
    files.delete(req.params.id);
    return res.status(404).send("Download link expired. Please request the file again.");
  }
  res.download(item.path, item.name);
});

setInterval(() => {
  const now = Date.now();
  for (const [id, item] of files) {
    if (item.expiresAt <= now) {
      try { fs.unlinkSync(item.path); } catch {}
      files.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

app.listen(PORT, "0.0.0.0", () =>
  console.log(`Downloader Master Gateway running on port ${PORT}`)
);
