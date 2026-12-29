/* QR Transfer — browser-only optical file transfer.
 * Protocol v1: gzip when beneficial -> optional PBKDF2/AES-GCM -> RS(10,8) -> QR frames.
 */
(() => {
  'use strict';

  const CHUNK_SIZE = 2050; // Base64 payload + compact frame header remains below QR v40-L byte capacity.
  const DATA_SYMBOLS = 8;
  const TOTAL_SYMBOLS = 10;
  const FRAME_MS = 150; // ~5.9 QR frames/second.
  const QR_CANVAS_SIZE = 1000;
  const QUIET_ZONE = 4;
  const PBKDF2_ITERATIONS = 250000;
  const APP_VERSION = 1;

  const $ = (id) => document.getElementById(id);
  const views = ['home', 'send', 'receive'];
  let deferredInstallPrompt = null;

  let selectedFile = null;
  let transferFrames = [];
  let transferMeta = null;
  let senderTimer = null;
  let senderFrameIndex = 0;
  let senderLoop = 0;
  let senderPaused = false;
  let wakeLock = null;
  let scannerActive = false;
  let cameraStream = null;
  let scanSourceType = null;
  let scanSourceObjectUrl = null;
  let scanRaf = null;
  let lastScanAt = 0;
  let receiveMeta = null;
  let receiveGroups = new Map();
  let recoveredPayload = null;
  let recoveredBlob = null;
  let finalizing = false;
  let currentDownloadUrl = null;

  function showView(name) {
    views.forEach((view) => $(
      `view-${view}`
    ).classList.toggle('active', view === name));
    if (name !== 'send') stopSender();
    if (name !== 'receive') stopScanner();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  document.querySelectorAll('[data-nav]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      showView(button.dataset.nav);
    });
  });
  $('go-send').addEventListener('click', () => showView('send'));
  $('go-receive').addEventListener('click', () => showView('receive'));

  // Install prompt: Chromium-based browsers expose this event when the PWA is installable.
  const installButton = $('install-app');
  const installHelp = $('install-help');
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installButton.classList.remove('hidden');
  });
  installButton.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice?.outcome === 'accepted') installButton.classList.add('hidden');
      return;
    }
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    installHelp.textContent = isIos
      ? 'To install on iPhone or iPad: open this page in Safari, tap Share, then choose “Add to Home Screen”.'
      : 'To install: open your browser menu and choose “Install app” or “Add to Home screen”. Make sure this site is opened over HTTPS.';
  });
  window.addEventListener('appinstalled', () => {
    installButton.classList.add('hidden');
    installHelp.textContent = 'QR Transfer is installed. You can now use it without an internet connection.';
  });
  const isIosBrowser = /iphone|ipad|ipod/i.test(navigator.userAgent) && !('standalone' in navigator && navigator.standalone);
  if (isIosBrowser) installButton.classList.remove('hidden');
  if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true) {
    installButton.classList.add('hidden');
    installHelp.textContent = 'Installed app. Sending and receiving work without an internet connection.';
  }

  document.querySelectorAll('[data-toggle-password]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = $(button.dataset.togglePassword);
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      button.textContent = reveal ? 'Hide' : 'Show';
    });
  });

  $('file-input').addEventListener('change', () => {
    selectedFile = $('file-input').files?.[0] || null;
    updateSelectedFile();
  });
  const drop = $('file-drop');
  drop.addEventListener('dragover', (event) => { event.preventDefault(); drop.classList.add('dragging'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('dragging');
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      selectedFile = file;
      updateSelectedFile();
    }
  });

  function updateSelectedFile() {
    $('file-name').textContent = selectedFile ? selectedFile.name : 'Choose a file';
    $('file-detail').textContent = selectedFile ? `${formatBytes(selectedFile.size)} · ${selectedFile.type || 'Unknown file type'}` : 'Tap here or drop a file';
    $('prepare-transfer').disabled = !selectedFile;
    $('send-stage').classList.add('hidden');
    $('prepare-status').textContent = '';
  }

  $('prepare-transfer').addEventListener('click', prepareTransfer);
  $('pause-send').addEventListener('click', toggleSender);
  $('export-video').addEventListener('click', exportVideo);
  $('start-camera').addEventListener('click', startCamera);
  $('stop-scanner').addEventListener('click', () => {
    stopScanner();
    $('scanner-panel').classList.add('hidden');
    setStatus('receive-status', 'Scanning stopped.');
  });
  $('video-input').addEventListener('change', startVideoScan);
  $('download-file').addEventListener('click', downloadRecoveredFile);
  $('receive-another').addEventListener('click', resetReceiver);

  function setStatus(id, text, type = '') {
    const node = $(id);
    node.textContent = text;
    node.className = `status-message${type ? ` ${type}` : ''}`;
  }

  function formatBytes(value) {
    if (!Number.isFinite(value)) return '—';
    if (value < 1024) return `${value} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let number = value / 1024;
    let unit = 0;
    while (number >= 1024 && unit < units.length - 1) { number /= 1024; unit += 1; }
    return `${number.toFixed(number >= 100 ? 0 : number >= 10 ? 1 : 2)} ${units[unit]}`;
  }

  function bytesToBase64Url(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToBytes(value) {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function randomHex(byteCount) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
    return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function streamTransform(bytes, format, mode) {
    const StreamClass = mode === 'compress' ? window.CompressionStream : window.DecompressionStream;
    if (!StreamClass) throw new Error(`${format} ${mode} is not supported by this browser.`);
    const stream = new Blob([bytes]).stream().pipeThrough(new StreamClass(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function deriveAesKey(password, salt, iterations) {
    const material = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  function metadataAad(meta) {
    // Keep this ordered and identical on sender and receiver.
    return new TextEncoder().encode(JSON.stringify({
      v: meta.v, id: meta.id, name: meta.name, type: meta.type,
      size: meta.size, payloadSize: meta.payloadSize, compressed: meta.compressed,
      encrypted: meta.encrypted, salt: meta.salt, iv: meta.iv,
      iterations: meta.iterations, sha256: meta.sha256,
      chunkSize: meta.chunkSize, groups: meta.groups, k: meta.k, n: meta.n
    }));
  }

  // GF(256), primitive polynomial 0x11d.
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let value = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = value;
      GF_LOG[value] = i;
      value <<= 1;
      if (value & 0x100) value ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
  })();
  function gfMul(a, b) { return (!a || !b) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]; }
  function gfInv(a) { if (!a) throw new Error('Singular Reed–Solomon matrix.'); return GF_EXP[255 - GF_LOG[a]]; }
  function gfPow(a, power) {
    if (power === 0) return 1;
    if (a === 0) return 0;
    return GF_EXP[(GF_LOG[a] * power) % 255];
  }

  function invertMatrix(matrix) {
    const size = matrix.length;
    const work = matrix.map((row, index) => [
      ...row,
      ...Array.from({ length: size }, (_, col) => col === index ? 1 : 0)
    ]);
    for (let col = 0; col < size; col += 1) {
      let pivot = col;
      while (pivot < size && work[pivot][col] === 0) pivot += 1;
      if (pivot === size) throw new Error('Unable to recover this QR group.');
      if (pivot !== col) [work[pivot], work[col]] = [work[col], work[pivot]];
      const scale = gfInv(work[col][col]);
      for (let j = 0; j < size * 2; j += 1) work[col][j] = gfMul(work[col][j], scale);
      for (let row = 0; row < size; row += 1) {
        if (row === col) continue;
        const factor = work[row][col];
        if (!factor) continue;
        for (let j = 0; j < size * 2; j += 1) work[row][j] ^= gfMul(factor, work[col][j]);
      }
    }
    return work.map((row) => row.slice(size));
  }

  let generatorMatrix = null;
  function getGeneratorMatrix() {
    if (generatorMatrix) return generatorMatrix;
    const vandermonde = Array.from({ length: TOTAL_SYMBOLS }, (_, row) =>
      Array.from({ length: DATA_SYMBOLS }, (_, col) => gfPow(row + 1, col))
    );
    const topInverse = invertMatrix(vandermonde.slice(0, DATA_SYMBOLS));
    generatorMatrix = vandermonde.map((row) =>
      Array.from({ length: DATA_SYMBOLS }, (_, col) => {
        let value = 0;
        for (let inner = 0; inner < DATA_SYMBOLS; inner += 1) value ^= gfMul(row[inner], topInverse[inner][col]);
        return value;
      })
    );
    return generatorMatrix;
  }

  function encodeReedSolomon(dataBlocks) {
    const matrix = getGeneratorMatrix();
    const size = dataBlocks[0].length;
    const result = dataBlocks.map((block) => block);
    for (let row = DATA_SYMBOLS; row < TOTAL_SYMBOLS; row += 1) {
      const parity = new Uint8Array(size);
      for (let col = 0; col < DATA_SYMBOLS; col += 1) {
        const coefficient = matrix[row][col];
        if (!coefficient) continue;
        const block = dataBlocks[col];
        for (let i = 0; i < size; i += 1) parity[i] ^= gfMul(coefficient, block[i]);
      }
      result.push(parity);
    }
    return result;
  }

  function decodeReedSolomon(received, chunkSize) {
    const matrix = getGeneratorMatrix();
    const chosen = [...received.entries()].slice(0, DATA_SYMBOLS);
    if (chosen.length < DATA_SYMBOLS) throw new Error('Not enough unique QR frames yet.');
    const inverse = invertMatrix(chosen.map(([index]) => matrix[index]));
    const source = Array.from({ length: DATA_SYMBOLS }, () => new Uint8Array(chunkSize));
    for (let outputIndex = 0; outputIndex < DATA_SYMBOLS; outputIndex += 1) {
      for (let inputIndex = 0; inputIndex < DATA_SYMBOLS; inputIndex += 1) {
        const coefficient = inverse[outputIndex][inputIndex];
        if (!coefficient) continue;
        const block = chosen[inputIndex][1];
        for (let byteIndex = 0; byteIndex < chunkSize; byteIndex += 1) {
          source[outputIndex][byteIndex] ^= gfMul(coefficient, block[byteIndex]);
        }
      }
    }
    return source;
  }

  async function prepareTransfer() {
    if (!selectedFile) return;
    if (!window.qrcode || !window.jsQR) {
      setStatus('prepare-status', 'The QR engine is still loading or could not be reached. Wait a moment and try again. If this persists, open the app online once so its offline assets can be installed.', 'error');
      return;
    }
    $('prepare-transfer').disabled = true;
    $('send-stage').classList.add('hidden');
    setStatus('prepare-status', 'Reading file…');
    try {
      const originalBytes = new Uint8Array(await selectedFile.arrayBuffer());
      const digest = await sha256Hex(originalBytes);
      let payload = originalBytes;
      let compressed = false;
      setStatus('prepare-status', 'Compressing file where possible…');
      try {
        const compressedBytes = await streamTransform(originalBytes, 'gzip', 'compress');
        if (compressedBytes.length < originalBytes.length) {
          payload = compressedBytes;
          compressed = true;
        }
      } catch (error) {
        // Older browsers may not implement CompressionStream; transfer uncompressed bytes.
      }

      const password = $('send-password').value; // Intentionally do not trim or impose a length limit.
      const encrypted = password.length > 0;
      let salt = null;
      let iv = null;
      let iterations = null;
      const transferId = randomHex(6);
      const totalGroups = Math.max(1, Math.ceil((payload.length + (encrypted ? 16 : 0)) / (DATA_SYMBOLS * CHUNK_SIZE)));
      const payloadSize = payload.length + (encrypted ? 16 : 0);

      const meta = {
        v: APP_VERSION,
        id: transferId,
        name: selectedFile.name || 'download.bin',
        type: selectedFile.type || 'application/octet-stream',
        size: originalBytes.length,
        payloadSize,
        compressed,
        encrypted,
        salt: null,
        iv: null,
        iterations: null,
        sha256: digest,
        chunkSize: CHUNK_SIZE,
        groups: totalGroups,
        k: DATA_SYMBOLS,
        n: TOTAL_SYMBOLS
      };

      if (encrypted) {
        setStatus('prepare-status', 'Deriving encryption key… this may take a moment.');
        salt = crypto.getRandomValues(new Uint8Array(16));
        iv = crypto.getRandomValues(new Uint8Array(12));
        iterations = PBKDF2_ITERATIONS;
        meta.salt = bytesToBase64Url(salt);
        meta.iv = bytesToBase64Url(iv);
        meta.iterations = iterations;
        const key = await deriveAesKey(password, salt, iterations);
        payload = new Uint8Array(await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: metadataAad(meta), tagLength: 128 }, key, payload
        ));
      }

      setStatus('prepare-status', `Building QR stream · ${totalGroups} recovery groups…`);
      const frames = [];
      const header = `H1|${transferId}|${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(meta)))}`;
      frames.push(header, header);
      const matrix = getGeneratorMatrix();
      for (let group = 0; group < totalGroups; group += 1) {
        const blocks = [];
        for (let index = 0; index < DATA_SYMBOLS; index += 1) {
          const start = (group * DATA_SYMBOLS + index) * CHUNK_SIZE;
          const block = new Uint8Array(CHUNK_SIZE);
          if (start < payload.length) block.set(payload.subarray(start, Math.min(start + CHUNK_SIZE, payload.length)));
          blocks.push(block);
        }
        const symbols = encodeReedSolomon(blocks);
        for (let index = 0; index < TOTAL_SYMBOLS; index += 1) {
          // A changing suffix alters QR modules between loops without changing packet data.
          const packet = `D1|${transferId}|${group}|${index}|${bytesToBase64Url(symbols[index])}|${randomHex(2)}`;
          frames.push(packet);
        }
        if (group % 12 === 0) await yieldToBrowser();
      }

      transferMeta = meta;
      transferFrames = frames;
      senderFrameIndex = 0;
      senderLoop = 0;
      senderPaused = false;
      $('send-frame-count').textContent = `${frames.length} frames · ~${Math.ceil(frames.length * FRAME_MS / 1000)} sec per loop · ${encrypted ? 'Encrypted' : 'Unencrypted'}`;
      $('send-stage-label').textContent = `${selectedFile.name} · ${formatBytes(selectedFile.size)}`;
      $('pause-send').textContent = 'Pause';
      $('send-stage').classList.remove('hidden');
      setStatus('prepare-status', `Ready · ${encrypted ? 'AES-256-GCM encryption enabled' : 'No encryption'} · ${DATA_SYMBOLS} of ${TOTAL_SYMBOLS} frames recover each group.`, 'success');
      drawCurrentSenderFrame();
      startSender();
      requestScreenWakeLock();
    } catch (error) {
      console.error(error);
      setStatus('prepare-status', error.message || 'Could not prepare this file.', 'error');
    } finally {
      $('prepare-transfer').disabled = !selectedFile;
    }
  }

  function yieldToBrowser() { return new Promise((resolve) => setTimeout(resolve, 0)); }

  function makeQrCanvas(payload, canvas, size = QR_CANVAS_SIZE) {
    const qr = qrcode(0, 'L');
    qr.addData(payload, 'Byte');
    qr.make();
    const count = qr.getModuleCount();
    const ctx = canvas.getContext('2d', { alpha: false });
    canvas.width = size;
    canvas.height = size;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    const total = count + QUIET_ZONE * 2;
    const unit = size / total;
    ctx.fillStyle = '#000000';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) {
          const x1 = Math.round((col + QUIET_ZONE) * unit);
          const y1 = Math.round((row + QUIET_ZONE) * unit);
          const x2 = Math.round((col + QUIET_ZONE + 1) * unit);
          const y2 = Math.round((row + QUIET_ZONE + 1) * unit);
          ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
        }
      }
    }
    return count;
  }

  function drawCurrentSenderFrame(targetCanvas = $('send-qr')) {
    if (!transferFrames.length) return;
    let payload = transferFrames[senderFrameIndex];
    if (payload.startsWith('D1|')) {
      const fields = payload.split('|');
      fields[5] = randomHex(2); // Re-randomize non-payload bits on each loop to vary the QR pattern.
      payload = fields.join('|');
    }
    try {
      const modules = makeQrCanvas(payload, targetCanvas);
      $('send-frame-label').textContent = `Frame ${senderFrameIndex + 1} of ${transferFrames.length} · ${modules} × ${modules} modules`;
      $('send-loop-label').textContent = `Loop ${senderLoop + 1}`;
      $('send-progress-bar').style.width = `${((senderFrameIndex + 1) / transferFrames.length) * 100}%`;
    } catch (error) {
      stopSender();
      setStatus('prepare-status', `QR frame is too large for this browser: ${error.message}`, 'error');
    }
  }

  function startSender() {
    clearInterval(senderTimer);
    if (!transferFrames.length || senderPaused) return;
    senderTimer = setInterval(() => {
      senderFrameIndex += 1;
      if (senderFrameIndex >= transferFrames.length) {
        senderFrameIndex = 0;
        senderLoop += 1;
      }
      drawCurrentSenderFrame();
    }, FRAME_MS);
  }

  function stopSender() {
    if (senderTimer) clearInterval(senderTimer);
    senderTimer = null;
    releaseScreenWakeLock();
  }

  function toggleSender() {
    senderPaused = !senderPaused;
    $('pause-send').textContent = senderPaused ? 'Resume' : 'Pause';
    if (senderPaused) stopSender();
    else { startSender(); requestScreenWakeLock(); }
  }

  async function exportVideo() {
    if (!transferFrames.length) return;
    if (!HTMLCanvasElement.prototype.captureStream || !window.MediaRecorder) {
      setStatus('prepare-status', 'Video export is not supported in this browser. Keep the QR stream open on this screen instead.', 'error');
      return;
    }
    const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4']
      .find((type) => MediaRecorder.isTypeSupported?.(type));
    if (!mimeType) {
      setStatus('prepare-status', 'This browser cannot export a supported video format. Use the live QR screen instead.', 'error');
      return;
    }
    const button = $('export-video');
    button.disabled = true;
    button.textContent = 'Recording one loop…';
    let stream;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = QR_CANVAS_SIZE;
      canvas.height = QR_CANVAS_SIZE;
      const context = canvas.getContext('2d');
      makeQrCanvas(transferFrames[0], canvas);
      stream = canvas.captureStream(7);
      const chunks = [];
      const recorder = new MediaRecorder(stream, { mimeType });
      const finished = new Promise((resolve, reject) => {
        recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
        recorder.onerror = () => reject(new Error('Video recording failed.'));
        recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      });
      recorder.start(1000);
      for (let i = 0; i < transferFrames.length; i += 1) {
        makeQrCanvas(transferFrames[i], canvas);
        // Force the current canvas frame to be painted before the next one.
        context.getImageData(0, 0, 1, 1);
        await new Promise((resolve) => setTimeout(resolve, FRAME_MS));
      }
      recorder.stop();
      const blob = await finished;
      const extension = mimeType.includes('mp4') ? 'mp4' : 'webm';
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${safeFilename(transferMeta?.name || 'qr-transfer')}.qr-transfer.${extension}`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setStatus('prepare-status', `Video exported (${formatBytes(blob.size)}). Loop it during playback or select it in Receive.`, 'success');
    } catch (error) {
      console.error(error);
      setStatus('prepare-status', error.message || 'Could not export video.', 'error');
    } finally {
      stream?.getTracks().forEach((track) => track.stop());
      button.disabled = false;
      button.textContent = 'Export 1 loop';
    }
  }

  function safeFilename(name) {
    return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'qr-transfer';
  }

  async function requestScreenWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    } catch (error) { /* Wake lock is an enhancement, not required. */ }
  }
  async function releaseScreenWakeLock() {
    try { await wakeLock?.release(); } catch (error) { /* ignore */ }
    wakeLock = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && transferFrames.length && !senderPaused && $('view-send').classList.contains('active')) requestScreenWakeLock();
  });

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('receive-status', 'Camera access is unavailable. Open this app over HTTPS or select a saved video.', 'error');
      return;
    }
    try {
      stopScanner();
      resetReceiveSession(false);
      cameraStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      });
      const video = $('camera-video');
      video.srcObject = cameraStream;
      video.classList.remove('hidden');
      $('gif-source').classList.add('hidden');
      await video.play();
      scanSourceType = 'camera';
      beginScanning(video);
      $('scanner-panel').classList.remove('hidden');
      $('receive-file-progress').classList.remove('hidden');
      $('scanner-title').textContent = 'Camera scanning';
      setStatus('receive-status', 'Camera active. Hold the QR stream steady and keep it in view.', 'success');
      requestScreenWakeLock();
    } catch (error) {
      stopScanner();
      setStatus('receive-status', error.message || 'Could not start the camera. Check browser permissions.', 'error');
    }
  }

  async function startVideoScan() {
    const file = $('video-input').files?.[0];
    if (!file) return;
    stopScanner();
    resetReceiveSession(false);
    $('scanner-panel').classList.remove('hidden');
    $('receive-file-progress').classList.remove('hidden');
    const url = URL.createObjectURL(file);
    scanSourceObjectUrl = url;
    if (file.type === 'image/gif' || file.name.toLowerCase().endsWith('.gif')) {
      const image = $('gif-source');
      image.src = url;
      image.classList.remove('hidden');
      $('camera-video').classList.add('hidden');
      image.onload = () => {
        scanSourceType = 'gif';
        beginScanning(image);
      };
      $('scanner-title').textContent = 'Scanning animated GIF';
    } else {
      const video = $('camera-video');
      video.srcObject = null;
      video.src = url;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      video.classList.remove('hidden');
      $('gif-source').classList.add('hidden');
      try {
        await video.play();
        scanSourceType = 'video';
        beginScanning(video);
      } catch (error) {
        setStatus('receive-status', 'Could not play this video in the browser. Try exporting as WebM or GIF.', 'error');
      }
      $('scanner-title').textContent = 'Scanning looping video';
    }
    setStatus('receive-status', 'Video selected. The app will loop it and collect recoverable QR frames.', 'success');
  }

  function beginScanning(source) {
    scannerActive = true;
    lastScanAt = 0;
    const canvas = $('scan-canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const tick = (timestamp) => {
      if (!scannerActive) return;
      if (timestamp - lastScanAt >= 95) {
        lastScanAt = timestamp;
        const width = source.videoWidth || source.naturalWidth || source.width;
        const height = source.videoHeight || source.naturalHeight || source.height;
        if (width && height) {
          const scale = Math.min(1, 1400 / width);
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          context.drawImage(source, 0, 0, canvas.width, canvas.height);
          try {
            const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
            const result = window.jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' });
            if (result?.data) handleQrPayload(result.data);
          } catch (error) {
            // Ignore individual frames that are not readable QR codes.
          }
        }
      }
      scanRaf = requestAnimationFrame(tick);
    };
    scanRaf = requestAnimationFrame(tick);
  }

  function stopScanner() {
    scannerActive = false;
    if (scanRaf) cancelAnimationFrame(scanRaf);
    scanRaf = null;
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    const video = $('camera-video');
    if (video) {
      video.pause();
      video.srcObject = null;
      if (scanSourceType === 'video') video.removeAttribute('src');
    }
    const image = $('gif-source');
    if (image) image.removeAttribute('src');
    if (scanSourceObjectUrl) URL.revokeObjectURL(scanSourceObjectUrl);
    scanSourceObjectUrl = null;
    scanSourceType = null;
    releaseScreenWakeLock();
  }

  function resetReceiveSession(clearUi = true) {
    receiveMeta = null;
    receiveGroups = new Map();
    recoveredPayload = null;
    recoveredBlob = null;
    finalizing = false;
    if (currentDownloadUrl) URL.revokeObjectURL(currentDownloadUrl);
    currentDownloadUrl = null;
    $('complete-panel').classList.add('hidden');
    $('receive-file-progress').classList.add('hidden');
    $('retry-decrypt').classList.add('hidden');
    if (clearUi) {
      $('scanner-panel').classList.add('hidden');
      setStatus('receive-status', 'Waiting for a QR stream.');
    }
  }

  function resetReceiver() {
    stopScanner();
    resetReceiveSession(true);
    $('video-input').value = '';
  }

  function handleQrPayload(text) {
    if (text.startsWith('H1|')) {
      handleHeader(text);
      return;
    }
    if (!text.startsWith('D1|') || !receiveMeta) return;
    const parts = text.split('|');
    if (parts.length < 5 || parts[1] !== receiveMeta.id) return;
    const group = Number(parts[2]);
    const index = Number(parts[3]);
    if (!Number.isInteger(group) || group < 0 || group >= receiveMeta.groups || !Number.isInteger(index) || index < 0 || index >= receiveMeta.n) return;
    if (receiveGroups.get(group)?.decoded) return;
    let block;
    try { block = base64UrlToBytes(parts[4]); } catch (error) { return; }
    if (block.length !== receiveMeta.chunkSize) return;
    if (!receiveGroups.has(group)) receiveGroups.set(group, { packets: new Map(), decoded: false, source: null });
    const groupState = receiveGroups.get(group);
    if (!groupState.packets.has(index)) groupState.packets.set(index, block);
    if (groupState.packets.size >= receiveMeta.k && !groupState.decoded) {
      try {
        groupState.source = decodeReedSolomon(groupState.packets, receiveMeta.chunkSize);
        groupState.decoded = true;
      } catch (error) {
        // A later loop may provide a better set of frames; keep collecting.
      }
    }
    updateReceiveProgress();
    maybeFinalizeTransfer();
  }

  function handleHeader(text) {
    const parts = text.split('|');
    if (parts.length !== 3) return;
    try {
      const meta = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[2])));
      const expectedGroups = Number.isSafeInteger(meta.payloadSize)
        ? Math.max(1, Math.ceil(meta.payloadSize / (DATA_SYMBOLS * CHUNK_SIZE)))
        : -1;
      if (meta.v !== APP_VERSION || meta.id !== parts[1] || !Number.isSafeInteger(meta.groups) || meta.groups < 1 ||
          meta.groups !== expectedGroups || meta.k !== DATA_SYMBOLS || meta.n !== TOTAL_SYMBOLS || meta.chunkSize !== CHUNK_SIZE ||
          !Number.isSafeInteger(meta.payloadSize) || meta.payloadSize < 0 ||
          !Number.isSafeInteger(meta.size) || meta.size < 0 ||
          typeof meta.name !== 'string' || typeof meta.type !== 'string' ||
          typeof meta.encrypted !== 'boolean' || typeof meta.compressed !== 'boolean' ||
          !/^[a-f0-9]{64}$/.test(meta.sha256 || '')) return;
      if (meta.encrypted && (meta.iterations !== PBKDF2_ITERATIONS ||
          base64UrlToBytes(meta.salt || '').length !== 16 || base64UrlToBytes(meta.iv || '').length !== 12)) return;
      if (receiveMeta?.id === meta.id) return;
      if (receiveMeta && receiveMeta.id !== meta.id) return; // Do not mix separate transfers in one receive session.
      receiveMeta = meta;
      $('receive-file-progress').classList.remove('hidden');
      $('receive-progress-title').textContent = meta.name || 'Receiving file';
      $('receive-progress-detail').textContent = `${formatBytes(meta.size)} · ${meta.encrypted ? 'Password protected' : 'Unencrypted'} · Recovering 8 of 10 frames per group`;
      setStatus('receive-status', `Transfer detected: ${meta.name || 'file'}. Collecting QR frames…`, 'success');
      updateReceiveProgress();
    } catch (error) {
      // Ignore malformed headers.
    }
  }

  function updateReceiveProgress() {
    if (!receiveMeta) return;
    let completed = 0;
    let uniquePackets = 0;
    for (const group of receiveGroups.values()) {
      if (group.decoded) completed += 1;
      uniquePackets += group.packets.size;
    }
    const percent = Math.floor((completed / receiveMeta.groups) * 100);
    $('receive-progress-value').textContent = `${percent}%`;
    $('receive-progress-bar').style.width = `${percent}%`;
    $('receive-progress-detail').textContent = `${completed} / ${receiveMeta.groups} recovery groups complete · ${uniquePackets} unique frames collected`;
  }

  async function maybeFinalizeTransfer() {
    if (!receiveMeta || finalizing) return;
    for (let group = 0; group < receiveMeta.groups; group += 1) {
      if (!receiveGroups.get(group)?.decoded) return;
    }
    finalizing = true;
    try {
      const combined = new Uint8Array(receiveMeta.groups * receiveMeta.k * receiveMeta.chunkSize);
      for (let group = 0; group < receiveMeta.groups; group += 1) {
        const blocks = receiveGroups.get(group).source;
        for (let index = 0; index < receiveMeta.k; index += 1) {
          combined.set(blocks[index], (group * receiveMeta.k + index) * receiveMeta.chunkSize);
        }
      }
      recoveredPayload = combined.slice(0, receiveMeta.payloadSize);
      stopScanner();
      $('scanner-panel').classList.add('hidden');
      await finalizeRecoveredPayload();
    } catch (error) {
      console.error(error);
      finalizing = false;
      setStatus('receive-status', error.message || 'Could not reconstruct the file.', 'error');
    }
  }

  async function finalizeRecoveredPayload() {
    if (!receiveMeta || !recoveredPayload) return;
    $('retry-decrypt').disabled = true;
    $('retry-decrypt').classList.add('hidden');
    setStatus('receive-status', 'Verifying and rebuilding file…');
    try {
      let payload = recoveredPayload;
      if (receiveMeta.encrypted) {
        const password = $('receive-password').value; // Empty is valid input; AES-GCM will reject it if wrong.
        const key = await deriveAesKey(password, base64UrlToBytes(receiveMeta.salt), receiveMeta.iterations);
        payload = new Uint8Array(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: base64UrlToBytes(receiveMeta.iv), additionalData: metadataAad(receiveMeta), tagLength: 128 },
          key,
          payload
        ));
      }
      if (receiveMeta.compressed) payload = await streamTransform(payload, 'gzip', 'decompress');
      if (payload.length !== receiveMeta.size) throw new Error('The recovered file size does not match the original.');
      const digest = await sha256Hex(payload);
      if (digest !== receiveMeta.sha256) throw new Error('Integrity check failed. The password may be wrong or the data may be damaged.');
      recoveredBlob = new Blob([payload], { type: receiveMeta.type || 'application/octet-stream' });
      $('complete-detail').textContent = `${receiveMeta.name} · ${formatBytes(payload.length)} · SHA-256 verified${receiveMeta.encrypted ? ' · Decrypted' : ''}`;
      $('complete-panel').classList.remove('hidden');
      $('download-file').disabled = false;
      $('retry-decrypt').classList.add('hidden');
      $('scanner-panel').classList.add('hidden');
      setStatus('receive-status', 'Transfer complete. The file passed its integrity check.', 'success');
      finalizing = true;
    } catch (error) {
      console.error(error);
      $('complete-panel').classList.remove('hidden');
      $('complete-detail').textContent = error.name === 'OperationError'
        ? 'Decryption failed. Check the password and try again.'
        : (error.message || 'Could not verify the recovered file.');
      $('download-file').disabled = true;
      $('retry-decrypt').classList.remove('hidden');
      $('retry-decrypt').disabled = false;
      setStatus('receive-status', 'The file is reconstructed but not verified yet. Check the password.', 'error');
      finalizing = true;
    }
  }

  function downloadRecoveredFile() {
    if (!recoveredBlob || !receiveMeta) return;
    if (currentDownloadUrl) URL.revokeObjectURL(currentDownloadUrl);
    currentDownloadUrl = URL.createObjectURL(recoveredBlob);
    const anchor = document.createElement('a');
    anchor.href = currentDownloadUrl;
    anchor.download = safeFilename(receiveMeta.name || 'received-file');
    anchor.click();
  }

  // Restore controls after a failed decryption so the password can be corrected without rescanning.
  $('receive-password').addEventListener('input', () => {
    if (recoveredPayload && receiveMeta?.encrypted) $('retry-decrypt').classList.remove('hidden');
  });
  $('retry-decrypt').addEventListener('click', () => {
    $('download-file').disabled = false;
    finalizeRecoveredPayload();
  });

  // Cache the app shell and QR libraries locally. This is what lets the installed PWA
  // launch offline; it does not mean file transfers use a network or cloud service.
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').then((registration) => registration.update().catch(() => {}))
      .catch((error) => console.warn('Service worker registration failed:', error));
  }

  if (!window.isSecureContext) {
    setStatus('receive-status', 'Camera access requires a secure context: use HTTPS or localhost.', 'error');
  }
})();
