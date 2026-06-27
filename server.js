'use strict';

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

// ─── Configuration ────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const HISTORY_FILE = path.join(__dirname, 'history.json');
const DEFAULT_DOWNLOAD_DIR = path.join(os.homedir(), 'Downloads', 'YT-Downloads');

// ─── In-memory job store ──────────────────────────────────────────────────────
// jobId → { status, progress, speed, eta, title, filename, outputPath, error, clients }
const jobs = new Map();

// ─── History ──────────────────────────────────────────────────────────────────
let downloadHistory = [];
try {
  if (fs.existsSync(HISTORY_FILE)) {
    downloadHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  }
} catch (e) {
  downloadHistory = [];
}

function saveHistory() {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(downloadHistory, null, 2));
  } catch (e) {
    console.error('Failed to save history:', e.message);
  }
}

function addToHistory(entry) {
  downloadHistory.unshift(entry);
  if (downloadHistory.length > 20) downloadHistory = downloadHistory.slice(0, 20);
  saveHistory();
}

// ─── Utility: find yt-dlp and ffmpeg ─────────────────────────────────────────
function findExecutable(name) {
  return new Promise((resolve) => {
    // Try WHERE/which first (works if it's on system PATH)
    const cmd = process.platform === 'win32' ? `where ${name}` : `which ${name}`;
    exec(cmd, (err, stdout) => {
      if (!err && stdout.trim()) {
        return resolve(stdout.trim().split('\n')[0].trim());
      }

      // Windows: scan all known Python install locations across versions 3.8–3.13
      if (process.platform === 'win32') {
        const versions = ['38', '39', '310', '311', '312', '313'];
        const bases = [
          path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python'),
          path.join(os.homedir(), 'AppData', 'Roaming', 'Python'),
          'C:\\Python38', 'C:\\Python39', 'C:\\Python310', 'C:\\Python311', 'C:\\Python312', 'C:\\Python313',
          path.join(os.homedir(), 'AppData', 'Local', 'Packages'),
        ];

        const candidates = [
          // Versioned Python Script paths
          ...versions.flatMap(v => [
            path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', `Python${v}`, 'Scripts', `${name}.exe`),
            path.join(os.homedir(), 'AppData', 'Roaming', 'Python', `Python${v}`, 'Scripts', `${name}.exe`),
            `C:\\Python${v}\\Scripts\\${name}.exe`,
          ]),
          // ffmpeg common locations
          `C:\\ffmpeg\\bin\\${name}.exe`,
          `C:\\ProgramData\\chocolatey\\bin\\${name}.exe`,
          path.join(os.homedir(), 'scoop', 'shims', `${name}.exe`),
          // Git for Windows / MSYS2 locations (MINGW64)
          `C:\\Program Files\\Git\\mingw64\\bin\\${name}.exe`,
          `C:\\msys64\\mingw64\\bin\\${name}.exe`,
          `C:\\msys64\\usr\\bin\\${name}.exe`,
        ];

        for (const c of candidates) {
          if (fs.existsSync(c)) {
            console.log(`[deps] Found ${name} at: ${c}`);
            return resolve(c);
          }
        }

        // Last resort for yt-dlp: try `python -m yt_dlp` via a version check
        if (name === 'yt-dlp') {
          const pythonCmds = ['python', 'python3', 'py'];
          let tried = 0;
          for (const py of pythonCmds) {
            exec(`${py} -m yt_dlp --version`, (err2, out2) => {
              tried++;
              if (!err2 && out2.trim()) {
                // Wrap as a callable command string — server will use it as-is
                console.log(`[deps] yt-dlp found via ${py} -m yt_dlp`);
                return resolve(`${py} -m yt_dlp`);
              }
              if (tried === pythonCmds.length) resolve(null);
            });
            return; // wait for async callbacks above
          }
          return;
        }
      } else {
        // Unix: try common extra locations
        const unixCandidates = [
          `/usr/local/bin/${name}`,
          `/usr/bin/${name}`,
          `${os.homedir()}/.local/bin/${name}`,
          `/opt/homebrew/bin/${name}`,
        ];
        for (const c of unixCandidates) {
          if (fs.existsSync(c)) return resolve(c);
        }
      }

      resolve(null);
    });
  });
}

// ─── Spawn helper — handles both 'yt-dlp' path and 'python -m yt_dlp' ───────
function spawnYtdlp(ytdlpPath, extraArgs, options) {
  if (ytdlpPath.includes(' ')) {
    const parts = ytdlpPath.split(' ');
    const cmd = parts[0];
    const prefix = parts.slice(1);
    return spawn(cmd, [...prefix, ...extraArgs], options || {});
  }
  return spawn(ytdlpPath, extraArgs, options || {});
}

// ─── SSE helper ──────────────────────────────────────────────────────────────
function sendSSE(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ─── Express App ─────────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── GET /api/check-deps ──────────────────────────────────────────────────────
app.get('/api/check-deps', async (req, res) => {
  const [ytdlpPath, ffmpegPath] = await Promise.all([
    findExecutable('yt-dlp'),
    findExecutable('ffmpeg'),
  ]);
  res.json({
    ytdlp: { found: !!ytdlpPath, path: ytdlpPath },
    ffmpeg: { found: !!ffmpegPath, path: ffmpegPath },
  });
});

// ─── POST /api/fetch-info ─────────────────────────────────────────────────────
app.post('/api/fetch-info', async (req, res) => {
  const { url } = req.body;
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Please enter a valid YouTube URL.' });
  }

  const ytdlpPath = await findExecutable('yt-dlp');
  if (!ytdlpPath) {
    return res.status(500).json({ error: 'yt-dlp not found. Please install it first.' });
  }

  const isPlaylist = url.includes('playlist?list=') || url.includes('&list=');

  const args = isPlaylist
    ? ['--flat-playlist', '--dump-json', '--no-warnings', '--playlist-end', '200', url]
    : ['--dump-json', '--no-warnings', '--no-playlist', url];

  const proc = spawnYtdlp(ytdlpPath, args);
  let rawOutput = '';
  let errorOutput = '';
  let items = [];

  proc.stdout.on('data', (chunk) => {
    rawOutput += chunk.toString();
    // Parse line-by-line for playlists (one JSON per line)
    const lines = rawOutput.split('\n');
    rawOutput = lines.pop(); // keep incomplete line
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        items.push(parsed);
      } catch (_) {}
    }
  });

  proc.stderr.on('data', (chunk) => {
    errorOutput += chunk.toString();
  });

  proc.on('close', (code) => {
    // Parse any remaining output
    if (rawOutput.trim()) {
      try {
        items.push(JSON.parse(rawOutput.trim()));
      } catch (_) {}
    }

    if (items.length === 0) {
      const errMsg = extractYtdlpError(errorOutput) || 'Failed to fetch video info.';
      return res.status(500).json({ error: errMsg });
    }

    if (isPlaylist && items.length > 1) {
      // Playlist mode
      const first = items[0];
      return res.json({
        type: 'playlist',
        title: first.playlist_title || first.playlist || 'Playlist',
        channel: first.channel || first.uploader || '',
        videoCount: items.length,
        videos: items.map((v, i) => ({
          index: i + 1,
          id: v.id,
          title: v.title || `Video ${i + 1}`,
          duration: formatDuration(v.duration),
          thumbnail: v.thumbnail || `https://img.youtube.com/vi/${v.id}/mqdefault.jpg`,
          url: v.url || v.webpage_url || `https://www.youtube.com/watch?v=${v.id}`,
        })),
      });
    } else {
      // Single video
      const v = items[0];
      return res.json({
        type: 'video',
        id: v.id,
        title: v.title || 'Unknown Title',
        channel: v.channel || v.uploader || '',
        duration: formatDuration(v.duration),
        thumbnail: v.thumbnail || `https://img.youtube.com/vi/${v.id}/mqdefault.jpg`,
        url: v.webpage_url || url,
        availableFormats: extractFormats(v.formats || []),
      });
    }
  });
});

// ─── POST /api/download ───────────────────────────────────────────────────────
app.post('/api/download', async (req, res) => {
  const { url, format, quality, outputDir, playlistItems, audioQuality } = req.body;

  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Invalid URL.' });
  }

  const ytdlpPath = await findExecutable('yt-dlp');
  if (!ytdlpPath) return res.status(500).json({ error: 'yt-dlp not found.' });

  const jobId = uuidv4();
  const outDir = outputDir || DEFAULT_DOWNLOAD_DIR;

  // Ensure output directory exists
  fs.mkdirSync(outDir, { recursive: true });

  const ffmpegPath = await findExecutable('ffmpeg');

  // Build yt-dlp args
  const args = buildYtdlpArgs({ url, format, quality, outDir, playlistItems, audioQuality, ffmpegPath });

  // Create job
  jobs.set(jobId, {
    status: 'queued',
    progress: 0,
    speed: '',
    eta: '',
    title: '',
    filename: '',
    outputPath: outDir,
    error: null,
    clients: new Set(),
    startedAt: new Date().toISOString(),
    format,
    quality,
  });

  res.json({ jobId });

  // Start download async
  startDownload(jobId, ytdlpPath, args, outDir, url, format, quality);
});

// ─── GET /api/progress/:jobId (SSE) ──────────────────────────────────────────
app.get('/api/progress/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) return res.status(404).json({ error: 'Job not found.' });

  // Set SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Add client
  job.clients.add(res);

  // Send current state immediately
  sendSSE(res, 'status', {
    status: job.status,
    progress: job.progress,
    speed: job.speed,
    eta: job.eta,
    title: job.title,
    filename: job.filename,
    outputPath: job.outputPath,
    error: job.error,
  });

  // Clean up on disconnect
  req.on('close', () => {
    job.clients.delete(res);
  });
});

// ─── GET /api/history ─────────────────────────────────────────────────────────
app.get('/api/history', (req, res) => {
  res.json(downloadHistory);
});

// ─── POST /api/open-file ──────────────────────────────────────────────────────
app.post('/api/open-file', (req, res) => {
  const { filePath, type } = req.body; // type: 'file' | 'folder'
  const target = type === 'folder' ? path.dirname(filePath) : filePath;

  if (!fs.existsSync(target)) {
    return res.status(404).json({ error: 'Path not found.' });
  }

  let cmd;
  if (process.platform === 'win32') {
    cmd = `start "" "${target}"`;
  } else if (process.platform === 'darwin') {
    cmd = `open "${target}"`;
  } else {
    cmd = `xdg-open "${target}"`;
  }

  exec(cmd, (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ ok: true });
  });
});

// ─── Core download logic ──────────────────────────────────────────────────────
function startDownload(jobId, ytdlpPath, args, outDir, url, format, quality) {
  const job = jobs.get(jobId);
  job.status = 'downloading';
  broadcastToJob(jobId, 'status', { status: 'downloading', progress: 0 });

  const proc = spawnYtdlp(ytdlpPath, args, { cwd: outDir });
  let lastFilename = '';
  let videoTitle = '';

  proc.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Progress line: [download]  42.3% of ~123.4MiB at 2.1MiB/s ETA 00:30
      const progressMatch = trimmed.match(
        /\[download\]\s+([\d.]+)%\s+of\s+~?([\d.]+\s*\w+)\s+at\s+([\d.]+\s*\w+\/s)\s+ETA\s+([\d:]+)/
      );
      if (progressMatch) {
        const progress = parseFloat(progressMatch[1]);
        const size = progressMatch[2];
        const speed = progressMatch[3];
        const eta = progressMatch[4];
        job.progress = progress;
        job.speed = speed;
        job.eta = eta;
        job.size = size;
        broadcastToJob(jobId, 'progress', { progress, speed, eta, size });
        continue;
      }

      // Destination line: [download] Destination: some_file.mp4
      const destMatch = trimmed.match(/\[download\] Destination:\s+(.+)/);
      if (destMatch) {
        lastFilename = path.basename(destMatch[1]);
        job.filename = lastFilename;
        broadcastToJob(jobId, 'status', { filename: lastFilename });
        continue;
      }

      // Already downloaded
      if (trimmed.includes('[download]') && trimmed.includes('has already been downloaded')) {
        const alreadyMatch = trimmed.match(/\[download\]\s+(.+)\s+has already been downloaded/);
        if (alreadyMatch) {
          lastFilename = path.basename(alreadyMatch[1]);
          job.filename = lastFilename;
        }
      }

      // Merger / ffmpeg processing
      if (trimmed.startsWith('[Merger]') || trimmed.startsWith('[ffmpeg]')) {
        job.status = 'processing';
        broadcastToJob(jobId, 'status', { status: 'processing' });
        continue;
      }

      // Extract video title from info line
      const infoMatch = trimmed.match(/\[info\] (.+): Downloading/);
      if (infoMatch) {
        videoTitle = infoMatch[1];
        job.title = videoTitle;
        broadcastToJob(jobId, 'status', { title: videoTitle });
      }

      // Playlist entry progress
      const plMatch = trimmed.match(/\[download\] Downloading item (\d+) of (\d+)/);
      if (plMatch) {
        broadcastToJob(jobId, 'playlist-progress', {
          current: parseInt(plMatch[1]),
          total: parseInt(plMatch[2]),
        });
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    // yt-dlp writes some info to stderr too — parse progress from it as well
    const lines = text.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const progressMatch = trimmed.match(
        /\[download\]\s+([\d.]+)%\s+of\s+~?([\d.]+\s*\w+)\s+at\s+([\d.]+\s*\w+\/s)\s+ETA\s+([\d:]+)/
      );
      if (progressMatch) {
        const progress = parseFloat(progressMatch[1]);
        job.progress = progress;
        job.speed = progressMatch[3];
        job.eta = progressMatch[4];
        broadcastToJob(jobId, 'progress', {
          progress,
          speed: progressMatch[3],
          eta: progressMatch[4],
          size: progressMatch[2],
        });
      }
    }
  });

  proc.on('close', (code) => {
    if (code === 0) {
      job.status = 'done';
      job.progress = 100;
      const finalPath = path.join(outDir, lastFilename || '');

      // Get file size
      let fileSize = '';
      try {
        if (lastFilename && fs.existsSync(finalPath)) {
          fileSize = formatBytes(fs.statSync(finalPath).size);
        }
      } catch (_) {}

      const historyEntry = {
        id: jobId,
        title: job.title || videoTitle || lastFilename || url,
        format: format || 'video',
        quality: quality || '',
        filename: lastFilename,
        filePath: finalPath,
        outputPath: outDir,
        fileSize,
        timestamp: new Date().toISOString(),
      };
      addToHistory(historyEntry);

      broadcastToJob(jobId, 'done', {
        status: 'done',
        progress: 100,
        filename: lastFilename,
        filePath: finalPath,
        outputPath: outDir,
        fileSize,
        historyEntry,
      });
    } else {
      job.status = 'failed';
      job.error = `yt-dlp exited with code ${code}`;
      broadcastToJob(jobId, 'error', { status: 'failed', error: job.error });
    }

    // Close all SSE clients after a short delay
    setTimeout(() => {
      for (const client of job.clients) {
        try { client.end(); } catch (_) {}
      }
      job.clients.clear();
      // Clean up job after 5 minutes
      setTimeout(() => jobs.delete(jobId), 5 * 60 * 1000);
    }, 1000);
  });
}

function broadcastToJob(jobId, event, data) {
  const job = jobs.get(jobId);
  if (!job) return;
  for (const client of job.clients) {
    try {
      sendSSE(client, event, data);
    } catch (_) {}
  }
}

// ─── Build yt-dlp args ────────────────────────────────────────────────────────
function buildYtdlpArgs({ url, format, quality, outDir, playlistItems, audioQuality, ffmpegPath }) {
  const args = ['--newline', '--no-warnings'];

  // Tell yt-dlp exactly where ffmpeg is — avoids PATH lookup issues
  if (ffmpegPath) {
    const ffmpegDir = ffmpegPath.includes(' ')
      ? path.dirname(ffmpegPath.split(' ')[0])  // unlikely for ffmpeg, safety
      : path.dirname(ffmpegPath);
    args.push('--ffmpeg-location', ffmpegDir);
  }

  if (format === 'audio') {
    // Audio-only MP3
    const qMap = { '320': '0', '192': '5', '128': '7' };
    const aq = qMap[audioQuality] || '0';
    args.push(
      '-f', 'bestaudio',
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', aq,
      '--embed-thumbnail',
      '--add-metadata',
      '-o', path.join(outDir, '%(title)s - %(uploader)s.%(ext)s')
    );
  } else {
    // Video with merged audio
    const heightMap = {
      '2160': 2160, '1080': 1080, '720': 720, '480': 480, '360': 360
    };
    const h = heightMap[quality] || 1080;
    const formatStr = h === 2160
      ? 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best'
      : `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`;

    args.push(
      '-f', formatStr,
      '--merge-output-format', 'mp4',
      '--embed-thumbnail',
      '--add-metadata',
      '-o', path.join(outDir, '%(title)s - %(uploader)s - %(height)sp.%(ext)s')
    );
  }

  // Playlist options
  const isPlaylist = url.includes('playlist?list=') || url.includes('&list=');
  if (isPlaylist) {
    args.push('--yes-playlist');
    if (playlistItems && playlistItems.length > 0) {
      args.push('--playlist-items', playlistItems.join(','));
    }
  } else {
    args.push('--no-playlist');
  }

  args.push(url);
  return args;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function isValidYouTubeUrl(url) {
  return /^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\/.+/.test(url);
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function extractYtdlpError(stderr) {
  const lines = stderr.split('\n').filter(l => l.includes('ERROR'));
  return lines.length > 0 ? lines[0].replace(/^.*ERROR[:\s]+/, '').trim() : null;
}

function extractFormats(formats) {
  const found = new Set();
  const available = [];
  for (const f of formats) {
    if (!f.height) continue;
    const h = f.height;
    if ([360, 480, 720, 1080, 1440, 2160].includes(h) && !found.has(h)) {
      found.add(h);
      available.push(h);
    }
  }
  return available.sort((a, b) => b - a);
}

// ─── Start server ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🎬 YT Downloader running at http://localhost:${PORT}`);
  console.log(`📁 Default download dir: ${DEFAULT_DOWNLOAD_DIR}\n`);
});
