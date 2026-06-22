const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const fs = require('fs/promises');
const path = require('path');

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

async function applyMetadataPolicy(sharp, pipeline, inputBuffer, metadataPolicy) {
  if (metadataPolicy === 'strip-all') {
    return;
  }

  if (metadataPolicy === 'preserve-exif-only') {
    const meta = await sharp(inputBuffer, { failOn: 'none' }).metadata();
    if (meta.exif) {
      pipeline.withMetadata({ exif: meta.exif });
    }
    return;
  }

  pipeline.withMetadata();
}

async function encodeWithQuality(sharp, inputBuffer, quality, format, metadataPolicy) {
  const pipeline = sharp(inputBuffer, { failOn: 'none' }).rotate();
  await applyMetadataPolicy(sharp, pipeline, inputBuffer, metadataPolicy);

  if (format === 'avif') {
    pipeline.avif({ quality, effort: 4, chromaSubsampling: '4:4:4' });
  } else if (format === 'webp') {
    pipeline.webp({ quality, effort: 5 });
  } else {
    pipeline.jpeg({
      quality,
      mozjpeg: true,
      progressive: true,
      chromaSubsampling: '4:4:4'
    });
  }

  return pipeline.toBuffer();
}

async function toComparableRgb(sharp, inputBuffer, width, height) {
  const pipeline = sharp(inputBuffer, { failOn: 'none' })
    .rotate()
    .removeAlpha();

  if (width && height) {
    pipeline.resize(width, height, { fit: 'fill' });
  } else {
    pipeline.resize({
      width: 320,
      height: 320,
      fit: 'inside',
      withoutEnlargement: true
    });
  }

  return pipeline.raw().toBuffer({ resolveWithObject: true });
}

function calculatePsnrAndTileGate(dataA, dataB, width, height) {
  const tileSize = 24;
  const tileMses = [];
  let totalMseAccum = 0;
  let pixelCount = 0;

  for (let tileY = 0; tileY < height; tileY += tileSize) {
    for (let tileX = 0; tileX < width; tileX += tileSize) {
      const yEnd = Math.min(height, tileY + tileSize);
      const xEnd = Math.min(width, tileX + tileSize);
      let tileAccum = 0;
      let tilePixels = 0;

      for (let y = tileY; y < yEnd; y += 1) {
        for (let x = tileX; x < xEnd; x += 1) {
          const idx = (y * width + x) * 3;
          const dr = dataA[idx] - dataB[idx];
          const dg = dataA[idx + 1] - dataB[idx + 1];
          const db = dataA[idx + 2] - dataB[idx + 2];
          const err = dr * dr + dg * dg + db * db;
          tileAccum += err;
          totalMseAccum += err;
          tilePixels += 1;
          pixelCount += 1;
        }
      }

      const tileMse = tilePixels > 0 ? tileAccum / (tilePixels * 3) : 0;
      tileMses.push(tileMse);
    }
  }

  const mse = pixelCount > 0 ? totalMseAccum / (pixelCount * 3) : 0;
  const psnrDb = mse <= 0 ? 99 : 20 * Math.log10(255) - 10 * Math.log10(mse);

  const sorted = tileMses.sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const p95TileMse = sorted.length > 0 ? sorted[index] : 0;
  return { psnrDb, p95TileMse };
}

async function chooseAutoQuality(sharp, inputBuffer, format) {
  const base = await toComparableRgb(sharp, inputBuffer);
  const width = base.info.width;
  const height = base.info.height;
  const minPsnr = format === 'jpeg' ? 34 : 35;
  const maxTileMse = format === 'jpeg' ? 95 : 85;

  let low = 35;
  let high = 90;
  let bestQuality = 90;
  let bestEval = { psnrDb: 99, p95TileMse: 0 };

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const encoded = await encodeWithQuality(sharp, inputBuffer, mid, format, 'strip-all');
    const candidate = await toComparableRgb(sharp, encoded, width, height);
    const evalResult = calculatePsnrAndTileGate(base.data, candidate.data, width, height);
    const pass = evalResult.psnrDb >= minPsnr && evalResult.p95TileMse <= maxTileMse;

    if (pass) {
      bestQuality = mid;
      bestEval = evalResult;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  return {
    qualityUsed: bestQuality,
    psnrDb: bestEval.psnrDb,
    p95TileMse: bestEval.p95TileMse
  };
}

ipcMain.handle('imgmini:compress-with-sharp', async (_event, payload) => {
  let sharp;
  try {
    sharp = require('sharp');
  } catch (error) {
    console.error('Sharp require failed:', error);
    throw new Error('Native compressor is unavailable. Please install dependencies again.');
  }

  try {
    const quality = clamp(Math.round((payload.quality ?? 0.75) * 100), 35, 95);
    const inputBuffer = Buffer.from(payload.arrayBuffer);
    const targetFormat = payload.format === 'avif' || payload.format === 'webp' ? payload.format : 'jpeg';
    const metadataPolicy =
      payload.metadataPolicy === 'strip-all' || payload.metadataPolicy === 'preserve-exif-only'
        ? payload.metadataPolicy
        : 'preserve-all';
    const autoPerceptual = Boolean(payload.autoPerceptual);
    const autoResult = autoPerceptual
      ? await chooseAutoQuality(sharp, inputBuffer, targetFormat)
      : {
          qualityUsed: quality,
          psnrDb: 0,
          p95TileMse: 0
        };

    const encoded = await encodeWithQuality(
      sharp,
      inputBuffer,
      autoResult.qualityUsed,
      targetFormat,
      metadataPolicy
    );
    const info = await sharp(encoded, { failOn: 'none' }).metadata();
    const mime = targetFormat === 'avif' ? 'image/avif' : targetFormat === 'webp' ? 'image/webp' : 'image/jpeg';
    const ext = targetFormat === 'avif' ? 'avif' : targetFormat === 'webp' ? 'webp' : 'jpg';

    return {
      base64: encoded.toString('base64'),
      outputBytes: info.size ?? encoded.length,
      mime,
      ext,
      qualityUsed: autoResult.qualityUsed,
      psnrDb: autoResult.psnrDb,
      p95TileMse: autoResult.p95TileMse,
      autoPerceptual,
      metadataPolicy
    };
  } catch (error) {
    console.error('Compression error:', error.message || error);
    throw error;
  }
});

ipcMain.handle('imgmini:save-batch-to-folder', async (_event, payload) => {
  const files = Array.isArray(payload?.files) ? payload.files : [];
  if (files.length === 0) {
    return { ok: false, reason: 'No files supplied.' };
  }

  const picked = await dialog.showOpenDialog({
    title: 'Choose Export Folder',
    properties: ['openDirectory', 'createDirectory']
  });

  if (picked.canceled || picked.filePaths.length === 0) {
    return { ok: false, reason: 'Export canceled.' };
  }

  const exportRoot = picked.filePaths[0];

  for (const file of files) {
    const relativePath = String(file.relativePath || file.fileName || '').replace(/\\/g, '/');
    if (!relativePath) {
      continue;
    }

    const safeRelative = path
      .normalize(relativePath)
      .replace(/^([/\\])+/, '')
      .replace(/\.\.(?:[/\\]|$)/g, '');

    const fullPath = path.join(exportRoot, safeRelative);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, Buffer.from(String(file.base64 || ''), 'base64'));
  }

  return { ok: true, exportRoot };
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 960,
    minHeight: 680,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    win.loadURL(devUrl);
    return;
  }

  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});