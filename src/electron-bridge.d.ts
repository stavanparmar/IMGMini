export {};

type MetadataPolicy = 'preserve-all' | 'preserve-exif-only' | 'strip-all';

declare global {
  interface Window {
    imgminiNative?: {
      compressWithSharp: (
        arrayBuffer: ArrayBuffer,
        quality: number,
        format: 'jpeg' | 'webp' | 'avif',
        autoPerceptual: boolean,
        metadataPolicy: MetadataPolicy
      ) => Promise<{
        base64: string;
        outputBytes: number;
        mime: string;
        ext: string;
        qualityUsed: number;
        psnrDb: number;
        p95TileMse: number;
        autoPerceptual: boolean;
        metadataPolicy: MetadataPolicy;
      }>;
      saveBatchToFolder: (files: Array<{ relativePath: string; fileName: string; base64: string }>) => Promise<{
        ok: boolean;
        reason?: string;
        exportRoot?: string;
      }>;
    };
  }
}
