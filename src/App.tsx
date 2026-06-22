import { ChangeEvent, DragEvent, UIEvent, useEffect, useMemo, useRef, useState } from 'react';
import imageCompression from 'browser-image-compression';
import JSZip from 'jszip';

type OutputFormat = 'jpeg' | 'webp' | 'avif';
type MetadataPolicy = 'preserve-all' | 'preserve-exif-only' | 'strip-all';
type OutputDestination = 'zip-download' | 'export-folder';

type CompressionPreset = {
  id: 'balanced' | 'smallest' | 'maximum';
  label: string;
  quality: number;
  format: OutputFormat;
};

const PRESETS: CompressionPreset[] = [
  { id: 'balanced', label: 'Balanced', quality: 0.78, format: 'jpeg' },
  { id: 'smallest', label: 'Smallest Size', quality: 0.6, format: 'avif' },
  { id: 'maximum', label: 'Maximum Quality', quality: 0.9, format: 'jpeg' }
];

type CompressionResult = {
  id: string;
  originalUrl: string;
  compressedUrl: string;
  originalName: string;
  relativePath: string;
  originalSizeKb: number;
  compressedSizeKb: number;
  reductionPct: number;
  fileName: string;
  outputFormat: OutputFormat;
  psnrDb: number;
  qualityUsed: number;
  perceptualTileGate: number;
  metadataPolicyApplied: MetadataPolicy;
  nativeBase64?: string;
  engine: 'sharp-native' | 'browser-fallback' | 'original-copy';
};

type CompareRefs = {
  left: HTMLDivElement | null;
  right: HTMLDivElement | null;
  syncingFrom: 'left' | 'right' | null;
};

type DataTransferItemWithEntry = DataTransferItem & {
  webkitGetAsEntry?: () => FileSystemEntry | null;
};

function formatSize(kb: number): string {
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  return `${(kb / 1024).toFixed(2)} MB`;
}

function safeFileStem(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function replaceExt(pathOrName: string, ext: string): string {
  return pathOrName.replace(/\.[^./\\]+$/, `.${ext}`);
}

function extensionForFormat(format: OutputFormat): string {
  if (format === 'webp') {
    return 'webp';
  }
  if (format === 'avif') {
    return 'avif';
  }
  return 'jpg';
}

function mimeForFormat(format: OutputFormat): string {
  if (format === 'webp') {
    return 'image/webp';
  }
  if (format === 'avif') {
    return 'image/avif';
  }
  return 'image/jpeg';
}

function shouldFallbackToBrowserCompression(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const normalized = message.toLowerCase();
  return (
    normalized.includes('cannot be decoded') ||
    normalized.includes('unsupported image format') ||
    normalized.includes('input buffer contains unsupported image format')
  );
}

function shouldUseOriginalCopyFallback(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const normalized = message.toLowerCase();
  return (
    normalized.includes('cannot be decoded') ||
    normalized.includes('decode') ||
    normalized.includes('unsupported image format') ||
    normalized.includes('input buffer contains unsupported image format')
  );
}

async function imageDataFromUrl(url: string, targetSize: number): Promise<ImageData> {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  await img.decode();

  const scale = Math.min(1, targetSize / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }
  ctx.drawImage(img, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height);
}

async function estimatePsnr(originalUrl: string, compressedUrl: string): Promise<number> {
  const [a, b] = await Promise.all([
    imageDataFromUrl(originalUrl, 420),
    imageDataFromUrl(compressedUrl, 420)
  ]);

  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const pixelCount = width * height;
  if (pixelCount === 0) {
    return 0;
  }

  let mse = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const dr = a.data[idx] - b.data[idx];
      const dg = a.data[idx + 1] - b.data[idx + 1];
      const db = a.data[idx + 2] - b.data[idx + 2];
      mse += dr * dr + dg * dg + db * db;
    }
  }
  mse /= pixelCount * 3;

  if (mse <= 0) {
    return 99;
  }
  return 20 * Math.log10(255) - 10 * Math.log10(mse);
}

const LIFETIME_SAVED_KEY = 'imgmini-lifetime-saved-kb';

export default function App() {
  const [busy, setBusy] = useState(false);
  const [quality, setQuality] = useState(0.78);
  const [format, setFormat] = useState<OutputFormat>('jpeg');
  const [autoPerceptual, setAutoPerceptual] = useState(false);
  const [metadataPolicy, setMetadataPolicy] = useState<MetadataPolicy>('preserve-all');
  const [outputDestination, setOutputDestination] = useState<OutputDestination>('zip-download');
  const [results, setResults] = useState<CompressionResult[]>([]);
  const [zoomById, setZoomById] = useState<Record<string, number>>({});
  const [splitById, setSplitById] = useState<Record<string, number>>({});
  const [presetId, setPresetId] = useState<CompressionPreset['id']>('balanced');
  const [error, setError] = useState<string | null>(null);
  const [zipBusy, setZipBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [processingInfo, setProcessingInfo] = useState<{
    index: number;
    total: number;
    name: string;
    previewUrl: string;
  } | null>(null);
  const [lifetimeSavedKb, setLifetimeSavedKb] = useState<number>(() => {
    const fromStorage = Number(globalThis.localStorage?.getItem(LIFETIME_SAVED_KEY) ?? '0');
    return Number.isFinite(fromStorage) && fromStorage > 0 ? fromStorage : 0;
  });
  const compareRefs = useRef<Record<string, CompareRefs>>({});
  const processingPreviewRef = useRef<string | null>(null);

  const maxSizeMb = useMemo(() => {
    const qualityPenalty = 1.3 - quality;
    return Math.max(0.2, Number((1.4 * qualityPenalty).toFixed(2)));
  }, [quality]);

  const totalOriginalKb = useMemo(
    () => results.reduce((sum, item) => sum + item.originalSizeKb, 0),
    [results]
  );
  const totalCompressedKb = useMemo(
    () => results.reduce((sum, item) => sum + item.compressedSizeKb, 0),
    [results]
  );
  const totalReduction = useMemo(() => {
    if (totalOriginalKb <= 0) {
      return 0;
    }
    return ((totalOriginalKb - totalCompressedKb) / totalOriginalKb) * 100;
  }, [totalCompressedKb, totalOriginalKb]);

  const totalSavedKb = useMemo(() => Math.max(0, totalOriginalKb - totalCompressedKb), [
    totalCompressedKb,
    totalOriginalKb
  ]);

  const avgPsnr = useMemo(() => {
    if (results.length === 0) {
      return 0;
    }
    return results.reduce((sum, item) => sum + item.psnrDb, 0) / results.length;
  }, [results]);

  const avgQualityUsed = useMemo(() => {
    if (results.length === 0) {
      return 0;
    }
    return results.reduce((sum, item) => sum + item.qualityUsed, 0) / results.length;
  }, [results]);

  const onPresetChange = (id: CompressionPreset['id']) => {
    setPresetId(id);
    const preset = PRESETS.find((entry) => entry.id === id);
    if (!preset) {
      return;
    }
    setQuality(preset.quality);
    setFormat(preset.format);
    setAutoPerceptual(false);
  };

  const releaseResultUrls = (items: CompressionResult[]) => {
    items.forEach((item) => {
      URL.revokeObjectURL(item.originalUrl);
      if (item.compressedUrl !== item.originalUrl) {
        URL.revokeObjectURL(item.compressedUrl);
      }
    });
  };

  useEffect(() => {
    return () => {
      releaseResultUrls(results);
      if (processingPreviewRef.current) {
        URL.revokeObjectURL(processingPreviewRef.current);
      }
    };
  }, [results]);

  useEffect(() => {
    globalThis.localStorage?.setItem(LIFETIME_SAVED_KEY, String(lifetimeSavedKb));
  }, [lifetimeSavedKb]);

  const compressWithBrowser = async (file: File, chosenFormat: OutputFormat): Promise<Blob> => {
    const canUseAvif = typeof HTMLCanvasElement !== 'undefined';
    const browserFormat: OutputFormat = chosenFormat === 'avif' && !canUseAvif ? 'webp' : chosenFormat;
    return imageCompression(file, {
      maxSizeMB: maxSizeMb,
      initialQuality: quality,
      useWebWorker: true,
      maxIteration: 6,
      fileType: mimeForFormat(browserFormat)
    });
  };

  const filesFromEntry = async (entry: FileSystemEntry): Promise<File[]> => {
    if (entry.isFile) {
      const fileEntry = entry as FileSystemFileEntry;
      return new Promise((resolve, reject) => {
        fileEntry.file((file) => resolve([file]), reject);
      });
    }

    if (entry.isDirectory) {
      const dirEntry = entry as FileSystemDirectoryEntry;
      const reader = dirEntry.createReader();
      const allEntries: FileSystemEntry[] = [];

      const readAll = async (): Promise<void> => {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
          reader.readEntries(resolve, reject);
        });

        if (batch.length === 0) {
          return;
        }

        allEntries.push(...batch);
        await readAll();
      };

      await readAll();
      const nested = await Promise.all(allEntries.map((child) => filesFromEntry(child)));
      return nested.flat();
    }

    return [];
  };

  const collectFilesFromDrop = async (items: DataTransferItemList): Promise<File[]> => {
    const entries = Array.from(items)
      .map((item) => (item as DataTransferItemWithEntry).webkitGetAsEntry?.())
      .filter((entry): entry is FileSystemEntry => entry !== null && entry !== undefined);

    if (entries.length === 0) {
      return [];
    }

    const nested = await Promise.all(entries.map((entry) => filesFromEntry(entry)));
    return nested.flat();
  };

  const isSupportedImageFile = (file: File): boolean => {
    const mime = file.type.toLowerCase();
    return (
      mime === 'image/jpeg' ||
      mime === 'image/jpg' ||
      mime === 'image/png' ||
      mime === 'image/webp' ||
      mime === 'image/avif'
    );
  };

  const compressFiles = async (incomingFiles: File[]) => {
    const files = incomingFiles.filter(isSupportedImageFile);
    if (files.length === 0) {
      setError('No supported image files found. Use JPG, PNG, WEBP, or AVIF.');
      return;
    }

    setBusy(true);
    setError(null);
    setProcessingInfo(null);

    try {
      const nextResults: CompressionResult[] = [];
      const failedFiles: string[] = [];

      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];

        if (processingPreviewRef.current) {
          URL.revokeObjectURL(processingPreviewRef.current);
          processingPreviewRef.current = null;
        }
        const previewUrl = URL.createObjectURL(file);
        processingPreviewRef.current = previewUrl;

        setProcessingInfo({
          index: index + 1,
          total: files.length,
          name: file.name,
          previewUrl
        });

        try {
          const originalUrl = URL.createObjectURL(file);
          let compressed: Blob;
          let nativeOutput:
            | {
                base64: string;
                outputBytes: number;
                mime: string;
                ext: string;
                qualityUsed: number;
                psnrDb: number;
                p95TileMse: number;
                autoPerceptual: boolean;
                metadataPolicy: MetadataPolicy;
              }
            | null = null;
          let ext = extensionForFormat(format);
          let outputFormat = format;
          let engine: CompressionResult['engine'] = 'browser-fallback';

          if (window.imgminiNative?.compressWithSharp) {
            try {
              nativeOutput = await window.imgminiNative.compressWithSharp(
                await file.arrayBuffer(),
                quality,
                format,
                autoPerceptual,
                metadataPolicy
              );
              const bytes = Uint8Array.from(atob(nativeOutput.base64), (char) => char.charCodeAt(0));
              compressed = new Blob([bytes], { type: nativeOutput.mime });
              ext = nativeOutput.ext;
              outputFormat = nativeOutput.ext === 'avif' ? 'avif' : nativeOutput.ext === 'webp' ? 'webp' : 'jpeg';
              engine = 'sharp-native';
            } catch (nativeError) {
              if (!shouldFallbackToBrowserCompression(nativeError)) {
                throw nativeError;
              }

              // Some camera/browser variants decode in Canvas but fail in Sharp; use browser fallback.
              console.warn('Native decode failed; using browser fallback for:', file.name, nativeError);
              compressed = await compressWithBrowser(file, format);
              outputFormat = compressed.type.includes('avif')
                ? 'avif'
                : compressed.type.includes('webp')
                  ? 'webp'
                  : 'jpeg';
              ext = extensionForFormat(outputFormat);
              nativeOutput = null;
              engine = 'browser-fallback';
            }
          } else {
            compressed = await compressWithBrowser(file, format);
            outputFormat = compressed.type.includes('avif')
              ? 'avif'
              : compressed.type.includes('webp')
                ? 'webp'
                : 'jpeg';
            ext = extensionForFormat(outputFormat);
          }

          const compressedUrl = URL.createObjectURL(compressed);
          const psnrDb = nativeOutput?.psnrDb && nativeOutput.psnrDb > 0
            ? nativeOutput.psnrDb
            : await estimatePsnr(originalUrl, compressedUrl);
          const originalSizeKb = file.size / 1024;
          const compressedSizeKb = compressed.size / 1024;
          const reductionPct = ((originalSizeKb - compressedSizeKb) / originalSizeKb) * 100;

          nextResults.push({
            id: `${file.name}-${file.lastModified}-${Math.random().toString(16).slice(2)}`,
            originalName: file.name,
            relativePath: file.webkitRelativePath || file.name,
            originalUrl,
            compressedUrl,
            originalSizeKb,
            compressedSizeKb,
            reductionPct,
            fileName: replaceExt(file.webkitRelativePath || file.name, ext),
            outputFormat,
            psnrDb,
            qualityUsed: nativeOutput?.qualityUsed ?? Math.round(quality * 100),
            perceptualTileGate: nativeOutput?.p95TileMse ?? 0,
            metadataPolicyApplied: nativeOutput?.metadataPolicy ?? 'strip-all',
            nativeBase64: nativeOutput?.base64,
            engine
          });
        } catch (fileError) {
          const errorMsg = fileError instanceof Error ? fileError.message : String(fileError ?? 'Unknown error');
          if (shouldUseOriginalCopyFallback(fileError)) {
            const passthroughUrl = URL.createObjectURL(file);
            const passthroughFormat: OutputFormat = file.type.includes('avif')
              ? 'avif'
              : file.type.includes('webp')
                ? 'webp'
                : 'jpeg';

            nextResults.push({
              id: `${file.name}-${file.lastModified}-${Math.random().toString(16).slice(2)}`,
              originalName: file.name,
              relativePath: file.webkitRelativePath || file.name,
              originalUrl: passthroughUrl,
              compressedUrl: passthroughUrl,
              originalSizeKb: file.size / 1024,
              compressedSizeKb: file.size / 1024,
              reductionPct: 0,
              fileName: file.webkitRelativePath || file.name,
              outputFormat: passthroughFormat,
              psnrDb: 0,
              qualityUsed: 0,
              perceptualTileGate: 0,
              metadataPolicyApplied: 'preserve-all',
              engine: 'original-copy'
            });
            failedFiles.push(`${file.name} (kept original; image could not be decoded)`);
          } else {
            console.error(`Failed to compress ${file.name}:`, fileError);
            failedFiles.push(`${file.name} (${errorMsg})`);
          }
        }
      }

      if (nextResults.length === 0) {
        if (failedFiles.length > 0) {
          setError(`Compression failed. ${failedFiles[0]}`);
        } else {
          setError('Compression failed. Try another image.');
        }
        return;
      }

      const batchSavedKb = nextResults.reduce(
        (sum, item) => sum + Math.max(0, item.originalSizeKb - item.compressedSizeKb),
        0
      );
      setLifetimeSavedKb((current) => current + batchSavedKb);

      setResults((current) => {
        releaseResultUrls(current);
        return nextResults;
      });

      setZoomById(() => {
        const next: Record<string, number> = {};
        nextResults.forEach((item) => {
          next[item.id] = 1;
        });
        return next;
      });

      setSplitById(() => {
        const next: Record<string, number> = {};
        nextResults.forEach((item) => {
          next[item.id] = 50;
        });
        return next;
      });

      if (failedFiles.length > 0) {
        setError(`Skipped ${failedFiles.length} file(s): ${failedFiles[0]}`);
      }
    } catch (e) {
      console.error('Full compression error:', e);
      const errorMsg = e instanceof Error ? e.message : String(e);
      console.error('Error message:', errorMsg);
      setError(`Compression failed: ${errorMsg}`);
    } finally {
      if (processingPreviewRef.current) {
        URL.revokeObjectURL(processingPreviewRef.current);
        processingPreviewRef.current = null;
      }
      setProcessingInfo(null);
      setBusy(false);
    }
  };

  const onFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length === 0) {
      return;
    }
    await compressFiles(files);
    event.target.value = '';
  };

  const onDropFiles = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);

    let files = Array.from(event.dataTransfer.files ?? []);
    if (event.dataTransfer.items?.length) {
      const nested = await collectFilesFromDrop(event.dataTransfer.items);
      if (nested.length > 0) {
        files = nested;
      }
    }

    await compressFiles(files);
  };

  const syncScroll = (resultId: string, from: 'left' | 'right', event: UIEvent<HTMLDivElement>) => {
    const entry = compareRefs.current[resultId];
    if (!entry) {
      return;
    }

    if (entry.syncingFrom && entry.syncingFrom !== from) {
      return;
    }

    const target = from === 'left' ? entry.right : entry.left;
    if (!target) {
      return;
    }

    entry.syncingFrom = from;
    const source = event.currentTarget;
    target.scrollLeft = source.scrollLeft;
    target.scrollTop = source.scrollTop;
    requestAnimationFrame(() => {
      const latest = compareRefs.current[resultId];
      if (latest) {
        latest.syncingFrom = null;
      }
    });
  };

  const onDownloadAllZip = async () => {
    if (results.length === 0 || zipBusy) {
      return;
    }

    setZipBusy(true);
    setError(null);
    try {
      const zip = new JSZip();
      for (const item of results) {
        const res = await fetch(item.compressedUrl);
        const blob = await res.blob();
        zip.file(item.fileName, blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const zipUrl = URL.createObjectURL(zipBlob);
      const anchor = document.createElement('a');
      anchor.href = zipUrl;
      anchor.download = `imgmini-export-${Date.now()}.zip`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(zipUrl);
    } catch (zipError) {
      console.error(zipError);
      setError('Could not create ZIP file. Please try again.');
    } finally {
      setZipBusy(false);
    }
  };

  const onExportToFolder = async () => {
    if (results.length === 0 || zipBusy) {
      return;
    }

    if (!window.imgminiNative?.saveBatchToFolder) {
      setError('Export to folder is available in desktop app only.');
      return;
    }

    const exportable = results.filter((item) => item.nativeBase64);
    if (exportable.length !== results.length) {
      setError('Export to folder currently requires native desktop compression for all files.');
      return;
    }

    setZipBusy(true);
    setError(null);
    try {
      const response = await window.imgminiNative.saveBatchToFolder(
        exportable.map((item) => ({
          relativePath: item.fileName,
          fileName: item.fileName,
          base64: item.nativeBase64 ?? ''
        }))
      );
      if (!response.ok) {
        if (response.reason !== 'Export canceled.') {
          setError(response.reason ?? 'Could not export files to folder.');
        }
      }
    } catch (folderExportError) {
      console.error(folderExportError);
      setError('Could not export files to folder.');
    } finally {
      setZipBusy(false);
    }
  };

  const onExportBatch = async () => {
    if (outputDestination === 'export-folder') {
      await onExportToFolder();
      return;
    }
    await onDownloadAllZip();
  };

  return (
    <main className="page">
      <section className="card">
        <div className="topBar">
          <h1>IMGMini</h1>
          <div className="savedCounterWrap">
            <div className="savedCounter">
              <span>Total Space Saved</span>
              <strong>{formatSize(lifetimeSavedKb)}</strong>
            </div>
            <button
              type="button"
              className="counterResetBtn"
              onClick={() => setLifetimeSavedKb(0)}
            >
              Reset
            </button>
          </div>
        </div>

        <p className="subtitle">Perceptual re-compression for desktop and mobile workflows.</p>

        <div className="threeColLayout">
          <section className="layoutPanel intakePanel">
            <h2 className="panelTitle">Intake</h2>
            <div
              className={`dropZone ${dragActive ? 'active' : ''}`}
              onDragEnter={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setDragActive(true);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setDragActive(true);
              }}
              onDragLeave={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setDragActive(false);
              }}
              onDrop={onDropFiles}
            >
              <div className="dropInner">
                <span className="dropBadge">
                  {busy && processingInfo ? (
                    <>
                      <img
                        src={processingInfo.previewUrl}
                        alt={`Processing ${processingInfo.name}`}
                        className="dropPreview"
                      />
                      <span className="dropCaption">
                        {processingInfo.index}/{processingInfo.total}
                      </span>
                    </>
                  ) : (
                    'Drop Images or a Folder Here'
                  )}
                </span>
              </div>
            </div>

            <div className="pickerRow">
              <label className="filePicker" htmlFor="imagePicker">
                Choose Images or a Folder
              </label>
            </div>

            <input
              id="imagePicker"
              type="file"
              accept="image/jpeg,image/jpg,image/png,image/webp"
              multiple
              onChange={onFilePicked}
              disabled={busy}
            />

            {busy && (
              <div className="status">
                <p className="statusText">
                  {processingInfo
                    ? `Optimizing ${processingInfo.index}/${processingInfo.total}`
                    : 'Optimizing image...'}
                </p>
                <div className="currentProgress" aria-hidden="true">
                  <div className="currentProgressBar" />
                </div>
              </div>
            )}
            {error && <p className="error">{error}</p>}
          </section>

          <section className="layoutPanel settingsPanel">
            <h2 className="panelTitle">Settings</h2>
            <div className="controls">
              <label htmlFor="preset">Export Preset</label>
              <select
                id="preset"
                value={presetId}
                onChange={(e) => onPresetChange(e.target.value as CompressionPreset['id'])}
              >
                {PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>

              <label htmlFor="quality">Quality: {Math.round(quality * 100)}%</label>
              <input
                id="quality"
                type="range"
                min={0.35}
                max={0.95}
                step={0.05}
                value={quality}
                onChange={(e) => {
                  setQuality(Number(e.target.value));
                  setPresetId('balanced');
                  setAutoPerceptual(false);
                }}
              />

              <label htmlFor="format">Output Format</label>
              <select
                id="format"
                value={format}
                onChange={(e) => {
                  setFormat(e.target.value as OutputFormat);
                  setPresetId('balanced');
                }}
              >
                <option value="jpeg">JPEG</option>
                <option value="webp">WebP</option>
                <option value="avif">AVIF</option>
              </select>

              <label htmlFor="metadataPolicy">Metadata Policy</label>
              <select
                id="metadataPolicy"
                value={metadataPolicy}
                onChange={(e) => setMetadataPolicy(e.target.value as MetadataPolicy)}
              >
                <option value="preserve-all">Preserve All Metadata</option>
                <option value="preserve-exif-only">Preserve EXIF Only</option>
                <option value="strip-all">Strip All Metadata</option>
              </select>

              <label htmlFor="outputDestination">Output Destination</label>
              <select
                id="outputDestination"
                value={outputDestination}
                onChange={(e) => setOutputDestination(e.target.value as OutputDestination)}
              >
                <option value="zip-download">Download as ZIP</option>
                <option value="export-folder">Export to Folder (Desktop)</option>
              </select>

              <label className="toggleRow" htmlFor="autoPerceptual">
                <input
                  id="autoPerceptual"
                  type="checkbox"
                  checked={autoPerceptual}
                  onChange={(e) => setAutoPerceptual(e.target.checked)}
                />
                Auto Perceptual Mode
              </label>
            </div>
          </section>

          <section className="layoutPanel summaryPanel">
            <h2 className="panelTitle">Summary</h2>
            {results.length > 0 ? (
              <>
                <div className="stats">
                  <div>
                    <p className="label">Total Original</p>
                    <p>{formatSize(totalOriginalKb)}</p>
                  </div>
                  <div>
                    <p className="label">Total Compressed</p>
                    <p>{formatSize(totalCompressedKb)}</p>
                  </div>
                  <div>
                    <p className="label">Avg Reduction</p>
                    <p>{Math.max(0, totalReduction).toFixed(1)}%</p>
                  </div>
                </div>

                <p className="label">Average PSNR: {avgPsnr.toFixed(1)} dB</p>
                <p className="label">Average Quality Used: {avgQualityUsed.toFixed(0)}%</p>
                <p className="label">Batch Saved: {formatSize(totalSavedKb)}</p>

                <div className="actionRow">
                  <button
                    type="button"
                    className="secondaryBtn"
                    onClick={onExportBatch}
                    disabled={zipBusy}
                  >
                    {zipBusy
                      ? outputDestination === 'export-folder'
                        ? 'Exporting...'
                        : 'Preparing ZIP...'
                      : outputDestination === 'export-folder'
                        ? 'Export Batch to Folder'
                        : 'Download All as ZIP'}
                  </button>
                </div>
              </>
            ) : (
              <p className="label">Load images to see compression metrics and export actions.</p>
            )}
          </section>
        </div>

        {results.length > 0 && (
          <>
            <div className="resultsList">
              {results.map((result) => (
                <article className="resultCard" key={result.id}>
                  <div className="resultHead">
                    <h3>{result.originalName}</h3>
                    <p>
                      {result.engine === 'sharp-native'
                        ? 'Native Sharp'
                        : result.engine === 'browser-fallback'
                          ? 'Browser Fallback'
                          : 'Original Copy'}
                      {' '}·
                      {' '}
                      {result.outputFormat.toUpperCase()}
                    </p>
                    {result.relativePath !== result.originalName && <p>{result.relativePath}</p>}
                    <p>Metadata: {result.metadataPolicyApplied.replace(/-/g, ' ')}</p>
                  </div>

                  <div className="stats perItem">
                    <div>
                      <p className="label">Original</p>
                      <p>{formatSize(result.originalSizeKb)}</p>
                    </div>
                    <div>
                      <p className="label">Compressed</p>
                      <p>{formatSize(result.compressedSizeKb)}</p>
                    </div>
                    <div>
                      <p className="label">Reduction</p>
                      <p>{Math.max(0, result.reductionPct).toFixed(1)}%</p>
                    </div>
                    <div>
                      <p className="label">PSNR</p>
                      <p>{result.psnrDb.toFixed(1)} dB</p>
                    </div>
                    <div>
                      <p className="label">Quality Used</p>
                      <p>{result.qualityUsed}%</p>
                    </div>
                  </div>

                  {result.engine === 'sharp-native' && autoPerceptual && (
                    <p className="label">Perceptual tile gate (p95 MSE): {result.perceptualTileGate.toFixed(1)}</p>
                  )}

                  <div className="previewGrid">
                    <figure>
                      <figcaption>Original</figcaption>
                      <div
                        className="compareViewport"
                        ref={(element) => {
                          compareRefs.current[result.id] ??= {
                            left: null,
                            right: null,
                            syncingFrom: null
                          };
                          compareRefs.current[result.id].left = element;
                        }}
                        onScroll={(event) => syncScroll(result.id, 'left', event)}
                      >
                        <img
                          src={result.originalUrl}
                          alt={`Original ${result.originalName}`}
                          style={{ transform: `scale(${zoomById[result.id] ?? 1})` }}
                        />
                      </div>
                    </figure>
                    <figure>
                      <figcaption>Compressed</figcaption>
                      <div
                        className="compareViewport"
                        ref={(element) => {
                          compareRefs.current[result.id] ??= {
                            left: null,
                            right: null,
                            syncingFrom: null
                          };
                          compareRefs.current[result.id].right = element;
                        }}
                        onScroll={(event) => syncScroll(result.id, 'right', event)}
                      >
                        <img
                          src={result.compressedUrl}
                          alt={`Compressed ${result.fileName}`}
                          style={{ transform: `scale(${zoomById[result.id] ?? 1})` }}
                        />
                      </div>
                    </figure>
                  </div>

                  <div className="zoomControl">
                    <label htmlFor={`zoom-${result.id}`}>Compare Zoom: {((zoomById[result.id] ?? 1) * 100).toFixed(0)}%</label>
                    <input
                      id={`zoom-${result.id}`}
                      type="range"
                      min={1}
                      max={3}
                      step={0.1}
                      value={zoomById[result.id] ?? 1}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        setZoomById((current) => ({
                          ...current,
                          [result.id]: value
                        }));
                      }}
                    />
                  </div>

                  <div className="splitCompare">
                    <p className="label">Split Compare</p>
                    <div className="splitCanvas">
                      <img
                        src={result.originalUrl}
                        alt={`Split original ${result.originalName}`}
                        className="splitImage"
                        style={{ transform: `scale(${zoomById[result.id] ?? 1})` }}
                      />
                      <div
                        className="splitOverlay"
                        style={{ width: `${splitById[result.id] ?? 50}%` }}
                      >
                        <img
                          src={result.compressedUrl}
                          alt={`Split compressed ${result.fileName}`}
                          className="splitImage"
                          style={{ transform: `scale(${zoomById[result.id] ?? 1})` }}
                        />
                      </div>
                      <div
                        className="splitDivider"
                        style={{ left: `${splitById[result.id] ?? 50}%` }}
                        aria-hidden="true"
                      />
                    </div>

                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={splitById[result.id] ?? 50}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        setSplitById((current) => ({
                          ...current,
                          [result.id]: value
                        }));
                      }}
                    />
                  </div>

                  <a className="download" href={result.compressedUrl} download={result.fileName}>
                    Download {result.fileName}
                  </a>
                </article>
              ))}
            </div>

            <button
              type="button"
              className="secondaryBtn"
              onClick={() => {
                setResults((current) => {
                  releaseResultUrls(current);
                  return [];
                });
                setZoomById({});
                setSplitById({});
                compareRefs.current = {};
              }}
            >
              Clear Results
            </button>
          </>
        )}
      </section>
    </main>
  );
}
