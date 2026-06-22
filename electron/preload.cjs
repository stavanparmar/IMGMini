const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('imgminiNative', {
  compressWithSharp: async (arrayBuffer, quality, format, autoPerceptual, metadataPolicy) => {
    return ipcRenderer.invoke('imgmini:compress-with-sharp', {
      arrayBuffer,
      quality,
      format,
      autoPerceptual,
      metadataPolicy
    });
  },
  saveBatchToFolder: async (files) => {
    return ipcRenderer.invoke('imgmini:save-batch-to-folder', { files });
  }
});
