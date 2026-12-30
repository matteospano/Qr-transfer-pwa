/* QR Transfer v0.3 — dual-stream optical transfer.
 * Protocol Q3: fixed-size systematic LT fountain packets, optional gzip, optional
 * PBKDF2/AES-256-GCM, per-packet CRC32 and final SHA-256 verification.
 */
(() => {
  'use strict';

  const BLOCK_SIZE = 700;
  const PROTOCOL = 'Q3';
  const PROTOCOL_VERSION = 3;
  const QR_ERROR_CORRECTION = 'L';
  const QR_QUIET_ZONE = 4;
  const PBKDF2_ITERATIONS = 250000;
  const DEFAULT_SCAN_INTERVAL_MS = 85;
  const META_EVERY_DATA_PAIRS = 24;
  const PROFILE = {
    reliable: { label: 'Reliable', fps: 4, overhead: 1.00 },
    balanced: { label: 'Balanced', fps: 6, overhead: 0.85 },
    fast: { label: 'Fast', fps: 8, overhead: 0.65 }
  };

  const $ = (id) => document.getElementById(id);
  const views = ['home', 'send', 'receive'];
  let deferredInstallPrompt = null;
  let selectedFile = null;
  let transferPackets = [];
  let transferMeta = null;
  let metaQrPayload = null;
  let senderTimer = null;
  let senderDataPair = 0;
  let senderDisplayFrame = 0;
  let senderLoop = 0;
  let metadataShownForLoop = -1;
  let senderPaused = false;
  let senderControlsTimer = null;
  let wakeLock = null;
  let senderModules = null;

  let cameraStream = null;
  let scannerActive = false;
  let scanRaf = null;
  let lastScanAt = 0;
  let scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS;
  let scanBusy = false;
  let scanCanvasContext = null;
  let barcodeDetector = null;

  let pendingTransferId = null;
  let pendingK = null;
  let pendingPackets = new Map();
  let receiveMeta = null;
  let receivePackets = new Map();
  let decodeWorker = null;
  let decodeInFlight = false;
  let nextDecodeThreshold = 0;
  let recoveredPayload = null;
  let recoveredBlob = null;
  let currentDownloadUrl = null;
  let finalizing = false;

  // ---------- Navigation and installation ----------
  function showView(name) {
    views.forEach((view) => $(`view-${view}`).classList.toggle('active', view === name));
    if (name !== 'send') stopSender();
    if (name !== 'receive') stopScanner();
    $('app-shell').classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  document.querySelectorAll('[data-nav]').forEach((element) => {
    element.addEventListener('click', (event) => {
      event.preventDefault();
      showView(element.dataset.nav);
    });
  });
  $('go-send').addEventListener('click', () => showView('send'));
  $('go-receive').addEventListener('click', () => showView('receive'));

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
      ? 'To install on iPhone: open this page in Safari, tap Share, then choose “Add to Home Screen”.'
      : 'Open the browser menu and choose “Install app” or “Add to Home screen”.';
  });
  window.addEventListener('appinstalled', () => {
    installButton.classList.add('hidden');
    installHelp.textContent = 'QR Transfer is installed. Its app files and QR engines are available offline.';
  });
  const isIosBrowser = /iphone|ipad|ipod/i.test(navigator.userAgent) && !('standalone' in navigator && navigator.standalone);
  if (isIosBrowser) installButton.classList.remove('hidden');
  if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true) {
    installButton.classList.add('hidden');
    installHelp.textContent = 'Installed app. Transfers work without an internet connection.';
  }

  document.querySelectorAll('[data-toggle-password]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = $(button.dataset.togglePassword);
      input.type = input.type === 'password' ? 'text' : 'password';
      button.textContent = input.type === 'password' ? 'Show' : 'Hide';
    });
  });

  // ---------- Sender setup ----------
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
    if (file) { selectedFile = file; updateSelectedFile(); }
  });
  $('lossy-enabled').addEventListener('change', () => {
    $('lossy-controls').classList.toggle('hidden', !$('lossy-enabled').checked);
  });
  $('lossy-quality').addEventListener('input', () => {
    $('lossy-quality-value').textContent = $('lossy-quality').value;
  });
  document.querySelectorAll('input[name="speed"]').forEach((input) => {
    input.addEventListener('change', () => {
      document.querySelectorAll('.speed-option').forEach((label) => label.classList.toggle('selected', label.querySelector('input').checked));
    });
  });
  $('prepare-transfer').addEventListener('click', prepareTransfer);

  function isLossyImageCandidate(file) {
    if (!file?.type) return false;
    return ['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/bmp'].includes(file.type.toLowerCase());
  }

  async function isAnimatedPng(file) {
    if (file.type?.toLowerCase() !== 'image/png') return false;
    // APNG declares animation through an acTL chunk near the beginning of the file.
    const header = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
    for (let i = 8; i <= header.length - 4; i += 1) {
      if (header[i] === 0x61 && header[i + 1] === 0x63 && header[i + 2] === 0x54 && header[i + 3] === 0x4c) return true;
    }
    return false;
  }

  function updateSelectedFile() {
    $('file-name').textContent = selectedFile ? selectedFile.name : 'Choose a file';
    $('file-detail').textContent = selectedFile ? `${formatBytes(selectedFile.size)} · ${selectedFile.type || 'Unknown file type'}` : 'Tap here or drop a file';
    $('prepare-transfer').disabled = !selectedFile;
    $('prepare-status').textContent = '';
    $('lossy-option').classList.toggle('hidden', !isLossyImageCandidate(selectedFile));
    $('lossy-enabled').checked = false;
    $('lossy-controls').classList.add('hidden');
    $('lossy-quality').value = '75';
    $('lossy-quality-value').textContent = '75';
  }

  // ---------- Small utilities ----------
  function setStatus(id, message, type = '') {
    const node = $(id);
    node.textContent = message;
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

  function yieldToBrowser() { return new Promise((resolve) => setTimeout(resolve, 0)); }

  function bytesToBase64Url(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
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
    return [...crypto.getRandomValues(new Uint8Array(byteCount))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function streamTransform(bytes, format, mode) {
    const StreamClass = mode === 'compress' ? window.CompressionStream : window.DecompressionStream;
    if (!StreamClass) throw new Error(`${format} ${mode} is not supported by this browser.`);
    const transformed = new Blob([bytes]).stream().pipeThrough(new StreamClass(format));
    return new Uint8Array(await new Response(transformed).arrayBuffer());
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let bit = 0; bit < 8; bit += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    return table;
  })();

  async function deriveAesKey(password, salt, iterations) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
  }

  function metadataAad(meta) {
    return new TextEncoder().encode(JSON.stringify({
      v: meta.v, id: meta.id, name: meta.name, type: meta.type, size: meta.size,
      payloadSize: meta.payloadSize, compressed: meta.compressed, lossy: meta.lossy,
      lossyQuality: meta.lossyQuality, encrypted: meta.encrypted, salt: meta.salt,
      iv: meta.iv, iterations: meta.iterations, sha256: meta.sha256,
      blockSize: meta.blockSize, k: meta.k, codedPacketCount: meta.codedPacketCount,
      packetCount: meta.packetCount, profile: meta.profile, fps: meta.fps
    }));
  }

  // ---------- Systematic LT fountain encoder ----------
  function makeRandom(seed) {
    let state = seed >>> 0;
    if (!state) state = 0x6d2b79f5;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 4294967296;
    };
  }

  function hashSeed(transferId, packetId) {
    let hash = 2166136261;
    for (let i = 0; i < transferId.length; i += 1) {
      hash ^= transferId.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= packetId;
    hash = Math.imul(hash, 0x9e3779b1);
    return hash >>> 0;
  }

  function makeFountainCdf(k) {
    if (k <= 3) return [1];
    const c = 0.03;
    const delta = 0.1;
    const r = c * Math.log(k / delta) * Math.sqrt(k);
    const m = Math.max(1, Math.min(k, Math.floor(k / r)));
    const weights = new Float64Array(k + 1);
    weights[1] = 1 / k;
    for (let degree = 2; degree <= k; degree += 1) weights[degree] = 1 / (degree * (degree - 1));
    for (let degree = 1; degree < m; degree += 1) weights[degree] += r / (degree * k);
    weights[m] += (r * Math.log(r / delta)) / k;
    let total = 0;
    for (let degree = 1; degree <= k; degree += 1) total += weights[degree];
    const cdf = new Float64Array(k);
    let cumulative = 0;
    for (let degree = 1; degree <= k; degree += 1) {
      cumulative += weights[degree] / total;
      cdf[degree - 1] = cumulative;
    }
    cdf[k - 1] = 1;
    return cdf;
  }

  function fountainSubset(k, packetId, transferId, cdf) {
    if (packetId < k) return [packetId];
    const random = makeRandom(hashSeed(transferId, packetId));
    const value = random();
    let low = 0;
    let high = cdf.length - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (value <= cdf[middle]) high = middle;
      else low = middle + 1;
    }
    const degree = Math.min(k, low + 1);
    const selected = new Set();
    while (selected.size < degree) selected.add(Math.floor(random() * k));
    return [...selected];
  }

  function xorInto(target, source) {
    for (let i = 0; i < target.length; i += 1) target[i] ^= source[i];
  }

  function packetText(id, kind, packetId, k, block) {
    const blockText = bytesToBase64Url(block);
    const prefix = `${PROTOCOL}|${id}|${kind}|${packetId}|${k.toString(16).padStart(8, '0')}|${blockText}`;
    return `${prefix}|${crc32(block).toString(16).padStart(8, '0')}`;
  }

  function makeSourceBlocks(payload) {
    const k = Math.max(1, Math.ceil(payload.length / BLOCK_SIZE));
    const blocks = new Array(k);
    for (let i = 0; i < k; i += 1) {
      const block = new Uint8Array(BLOCK_SIZE);
      const start = i * BLOCK_SIZE;
      if (start < payload.length) block.set(payload.subarray(start, Math.min(start + BLOCK_SIZE, payload.length)));
      blocks[i] = block;
    }
    return blocks;
  }


  // This tiny async wrapper keeps packet generation from freezing the page.
  async function generatePackets(payload, transferId, k, codedPacketCount) {
    const blocks = makeSourceBlocks(payload);
    const cdf = makeFountainCdf(k);
    const packets = new Array(codedPacketCount);
    for (let packetId = 0; packetId < codedPacketCount; packetId += 1) {
      let symbol;
      if (packetId < k) symbol = blocks[packetId];
      else {
        symbol = new Uint8Array(BLOCK_SIZE);
        for (const sourceIndex of fountainSubset(k, packetId, transferId, cdf)) xorInto(symbol, blocks[sourceIndex]);
      }
      packets[packetId] = packetText(transferId, 'D', packetId.toString(16).padStart(8, '0'), k, symbol);
      if ((packetId & 31) === 31) {
        $('prepare-status').textContent = `Building dual QR stream… ${Math.round(((packetId + 1) / codedPacketCount) * 100)}%`;
        await yieldToBrowser();
      }
    }
    return packets;
  }

  // ---------- Optional lossy image step ----------
  async function imageToWebP(file, quality) {
    let bitmap;
    let objectUrl = null;
    try {
      if ('createImageBitmap' in window) bitmap = await createImageBitmap(file);
      else {
        objectUrl = URL.createObjectURL(file);
        const image = new Image();
        image.src = objectUrl;
        if (image.decode) await image.decode();
        else await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
        bitmap = image;
      }
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d', { alpha: true });
      context.drawImage(bitmap, 0, 0);
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((result) => result ? resolve(result) : reject(new Error('This browser could not encode the image as WebP.')), 'image/webp', quality / 100);
      });
      if (blob.type !== 'image/webp') throw new Error('This browser does not support WebP encoding. Disable lossy image compression or use a supported browser.');
      return blob;
    } finally {
      if (bitmap && 'close' in bitmap) bitmap.close();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }

  function replaceExtension(name, extension) {
    const base = name.replace(/\.[^/.]+$/, '') || 'image';
    return `${base}.${extension}`;
  }

  // ---------- Sender preparation ----------
  async function prepareTransfer() {
    if (!selectedFile || !window.qrcode) {
      setStatus('prepare-status', 'The QR encoder is not ready. Reopen the installed app and try again.', 'error');
      return;
    }

    // Request fullscreen synchronously from the user's tap where supported.
    const fullscreenPromise = requestDocumentFullscreen();
    $('prepare-transfer').disabled = true;
    $('prepare-status').textContent = 'Reading file…';
    try {
      let workingBlob = selectedFile;
      let workingName = selectedFile.name || 'transfer.bin';
      let workingType = selectedFile.type || 'application/octet-stream';
      let lossyApplied = false;
      const lossyQuality = Number($('lossy-quality').value);

      if ($('lossy-enabled').checked) {
        if (!isLossyImageCandidate(selectedFile)) throw new Error('Lossy compression is available only for supported static images.');
        if (await isAnimatedPng(selectedFile)) throw new Error('Animated PNG files are not supported by lossy image conversion. The original file can still be transferred unchanged.');
        setStatus('prepare-status', 'Converting image to WebP…');
        const converted = await imageToWebP(selectedFile, lossyQuality);
        if (converted.size < selectedFile.size) {
          workingBlob = converted;
          workingName = replaceExtension(workingName, 'webp');
          workingType = 'image/webp';
          lossyApplied = true;
        } else {
          setStatus('prepare-status', 'WebP would not make this image smaller. The original image will be sent unchanged.');
          await yieldToBrowser();
        }
      }

      const plainBytes = new Uint8Array(await workingBlob.arrayBuffer());
      const digest = await sha256Hex(plainBytes);
      let payload = plainBytes;
      let compressed = false;
      setStatus('prepare-status', 'Applying lossless compression where useful…');
      try {
        const compressedBytes = await streamTransform(plainBytes, 'gzip', 'compress');
        if (compressedBytes.length < plainBytes.length) {
          payload = compressedBytes;
          compressed = true;
        }
      } catch {
        // Unsupported CompressionStream: send the original bytes without lossless compression.
      }

      const password = $('send-password').value; // Empty means unencrypted. No UI length limit.
      const encrypted = password.length > 0;
      const transferId = randomHex(8);
      const payloadSize = payload.length + (encrypted ? 16 : 0);
      const k = Math.max(1, Math.ceil(payloadSize / BLOCK_SIZE));
      if (k > 100000) throw new Error('This mobile prototype supports up to 100,000 fixed-size source blocks. Try a smaller file.');
      const selectedProfile = document.querySelector('input[name="speed"]:checked')?.value || 'balanced';
      const profile = PROFILE[selectedProfile] || PROFILE.balanced;
      let repairCount = k >= 4 ? Math.max(4, Math.ceil(k * profile.overhead)) : 0;
      if ((k + repairCount) % 2 !== 0) repairCount += 1;
      const codedPacketCount = k + repairCount;
      const packetCount = codedPacketCount;
      const salt = encrypted ? crypto.getRandomValues(new Uint8Array(16)) : null;
      const iv = encrypted ? crypto.getRandomValues(new Uint8Array(12)) : null;

      const meta = {
        v: PROTOCOL_VERSION,
        id: transferId,
        name: workingName,
        type: workingType,
        size: plainBytes.length,
        payloadSize,
        compressed,
        lossy: lossyApplied,
        lossyQuality: lossyApplied ? lossyQuality : null,
        encrypted,
        salt: salt ? bytesToBase64Url(salt) : null,
        iv: iv ? bytesToBase64Url(iv) : null,
        iterations: encrypted ? PBKDF2_ITERATIONS : null,
        sha256: digest,
        blockSize: BLOCK_SIZE,
        k,
        repairCount,
        codedPacketCount,
        packetCount,
        profile: selectedProfile,
        fps: profile.fps
      };

      if (encrypted) {
        setStatus('prepare-status', 'Deriving encryption key and encrypting…');
        const key = await deriveAesKey(password, salt, PBKDF2_ITERATIONS);
        payload = new Uint8Array(await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: metadataAad(meta), tagLength: 128 }, key, payload
        ));
      }
      if (payload.length !== payloadSize) throw new Error('Internal payload-size mismatch.');

      const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
      if (metaBytes.length > BLOCK_SIZE) throw new Error('Transfer metadata is too large for the fixed QR packet.');
      const metaBlock = new Uint8Array(BLOCK_SIZE);
      metaBlock.set(metaBytes);
      const metaQr = packetText(transferId, 'M', 'ffffffff', k, metaBlock);

      setStatus('prepare-status', `Encoding ${codedPacketCount.toLocaleString()} fixed-size fountain packets…`);
      const generatedPackets = await generatePackets(payload, transferId, k, codedPacketCount);
      // Interleave systematic and repair symbols before splitting the sequence
      // into two halves. Both optical regions then carry a useful mix of data.
      const packets = [];
      let sourceIndex = 0;
      let repairIndex = k;
      while (sourceIndex < k || repairIndex < codedPacketCount) {
        if (sourceIndex < k) packets.push(generatedPackets[sourceIndex++]);
        if (repairIndex < codedPacketCount) packets.push(generatedPackets[repairIndex++]);
      }
      transferMeta = meta;
      metaQrPayload = metaQr;
      transferPackets = packets;
      senderDataPair = 0;
      senderDisplayFrame = 0;
      senderLoop = 0;
      metadataShownForLoop = -1;
      senderPaused = false;
      senderModules = null;
      $('sender-pause').textContent = 'Pause';
      $('sender-file-label').textContent = `${workingName} · ${formatBytes(plainBytes.length)}${lossyApplied ? ` · WebP ${lossyQuality}%` : ''}`;
      $('sender-screen').classList.remove('hidden');
      $('app-shell').classList.add('hidden');
      await fullscreenPromise.catch(() => {});
      try { await screen.orientation?.lock?.('portrait'); } catch { /* Not supported on every device. */ }
      requestScreenWakeLock();
      drawSenderPair();
      startSender();
      setStatus('prepare-status', `Ready · ${profile.label} · ${profile.fps} frame/s · 2 QR codes per frame · ${encrypted ? 'encrypted' : 'unencrypted'}.`, 'success');
    } catch (error) {
      console.error(error);
      setStatus('prepare-status', error.message || 'Could not prepare this transfer.', 'error');
      await exitDocumentFullscreen();
    } finally {
      $('prepare-transfer').disabled = !selectedFile;
    }
  }

  // ---------- QR rendering and dual-stream sender ----------
  function renderQrSize() {
    const dpr = Math.min(4, window.devicePixelRatio || 1);
    const cssSide = Math.min(window.innerWidth, window.innerHeight / 2);
    return Math.max(900, Math.min(1800, Math.round(cssSide * dpr)));
  }

  function makeQrCanvas(payload, canvas) {
    const qr = window.qrcode(0, QR_ERROR_CORRECTION);
    qr.addData(payload, 'Byte');
    qr.make();
    const modules = qr.getModuleCount();
    if (senderModules === null) senderModules = modules;
    if (modules !== senderModules) throw new Error('QR packet sizes are not uniform. Please report this file to the developer.');

    const size = renderQrSize();
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d', { alpha: false });
    context.imageSmoothingEnabled = false;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, size, size);
    const gridSize = modules + QR_QUIET_ZONE * 2;
    const unit = size / gridSize;
    context.fillStyle = '#000000';
    for (let row = 0; row < modules; row += 1) {
      for (let column = 0; column < modules; column += 1) {
        if (!qr.isDark(row, column)) continue;
        const x1 = Math.round((column + QR_QUIET_ZONE) * unit);
        const y1 = Math.round((row + QR_QUIET_ZONE) * unit);
        const x2 = Math.round((column + QR_QUIET_ZONE + 1) * unit);
        const y2 = Math.round((row + QR_QUIET_ZONE + 1) * unit);
        context.fillRect(x1, y1, x2 - x1, y2 - y1);
      }
    }
    return modules;
  }

  function drawSenderPair() {
    if (!transferPackets.length || !metaQrPayload) return;
    try {
      const top = $('sender-qr-top');
      const bottom = $('sender-qr-bottom');
      const packetCount = transferPackets.length;
      const half = packetCount / 2;
      const loopStartNeedsMetadata = senderDataPair === 0 && metadataShownForLoop !== senderLoop;
      const periodicMetadataDue = senderDisplayFrame > 0 && senderDisplayFrame % META_EVERY_DATA_PAIRS === 0;
      const isMetadataFrame = loopStartNeedsMetadata || periodicMetadataDue;
      let modules;
      if (isMetadataFrame) {
        modules = makeQrCanvas(metaQrPayload, top);
        makeQrCanvas(metaQrPayload, bottom);
        if (loopStartNeedsMetadata) metadataShownForLoop = senderLoop;
      } else {
        const pairIndex = senderDataPair;
        modules = makeQrCanvas(transferPackets[pairIndex], top);
        const lowerIndex = (pairIndex + half) % packetCount;
        makeQrCanvas(transferPackets[lowerIndex], bottom);
        senderDataPair += 1;
        if (senderDataPair >= packetCount) {
          senderDataPair = 0;
          senderLoop += 1;
        }
      }
      $('sender-frame-label').textContent = `${modules} × ${modules} modules · ${transferMeta.fps} FPS`;
      $('sender-loop-label').textContent = `Loop ${senderLoop + 1}`;
      $('sender-progress-bar').style.width = `${Math.round((senderDataPair / packetCount) * 100)}%`;
    } catch (error) {
      console.error(error);
      stopSender();
      $('sender-screen').classList.add('hidden');
      $('app-shell').classList.remove('hidden');
      setStatus('prepare-status', `Could not render QR stream: ${error.message}`, 'error');
    }
  }

  function startSender() {
    clearTimeout(senderTimer);
    if (!transferPackets.length || senderPaused) return;
    const frameMs = 1000 / transferMeta.fps;
    const tick = () => {
      if (senderPaused || $('sender-screen').classList.contains('hidden')) return;
      senderDisplayFrame += 1;
      drawSenderPair();
      senderTimer = setTimeout(tick, frameMs);
    };
    senderTimer = setTimeout(tick, frameMs);
  }

  function stopSender() {
    clearTimeout(senderTimer);
    senderTimer = null;
    clearTimeout(senderControlsTimer);
    $('sender-screen').classList.add('hidden');
    senderPaused = false;
    transferPackets = [];
    transferMeta = null;
    metaQrPayload = null;
    releaseScreenWakeLock();
  }

  function showSenderControls() {
    $('sender-controls').classList.remove('hidden');
    $('sender-tap-hint').classList.add('hidden');
    clearTimeout(senderControlsTimer);
    senderControlsTimer = setTimeout(() => {
      $('sender-controls').classList.add('hidden');
      $('sender-tap-hint').classList.add('hidden');
    }, 1800);
  }

  $('sender-screen').addEventListener('click', (event) => {
    if (event.target.closest('.screen-controls-card')) return;
    if ($('sender-controls').classList.contains('hidden')) showSenderControls();
    else {
      $('sender-controls').classList.add('hidden');
      $('sender-tap-hint').classList.add('hidden');
      clearTimeout(senderControlsTimer);
    }
  });
  $('sender-stop').addEventListener('click', async (event) => {
    event.stopPropagation();
    stopSender();
    $('app-shell').classList.remove('hidden');
    showView('send');
    await exitDocumentFullscreen();
  });
  $('sender-pause').addEventListener('click', (event) => {
    event.stopPropagation();
    senderPaused = !senderPaused;
    $('sender-pause').textContent = senderPaused ? 'Resume' : 'Pause';
    if (senderPaused) clearTimeout(senderTimer);
    else startSender();
    showSenderControls();
  });

  // ---------- Screen / wake lock helpers ----------
  async function requestDocumentFullscreen() {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      try { await document.documentElement.requestFullscreen(); } catch { /* iOS standalone already uses the full display. */ }
    }
  }
  async function exitDocumentFullscreen() {
    if (document.fullscreenElement && document.exitFullscreen) {
      try { await document.exitFullscreen(); } catch { /* Ignore browser restrictions. */ }
    }
  }
  async function requestScreenWakeLock() {
    try { if ('wakeLock' in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch { /* Enhancement only. */ }
  }
  async function releaseScreenWakeLock() {
    try { await wakeLock?.release(); } catch { /* Ignore. */ }
    wakeLock = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !$('sender-screen').classList.contains('hidden') && !senderPaused) requestScreenWakeLock();
  });

  // ---------- Camera receiver ----------
  $('start-camera').addEventListener('click', startCamera);
  $('stop-scanner').addEventListener('click', async () => {
    stopScanner();
    $('app-shell').classList.remove('hidden');
    showView('receive');
    await exitDocumentFullscreen();
  });
  $('download-file').addEventListener('click', downloadRecoveredFile);
  $('retry-decrypt').addEventListener('click', finalizeRecoveredPayload);
  $('receive-another').addEventListener('click', resetReceiver);

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('receive-status', 'Camera access requires HTTPS and a browser that supports getUserMedia.', 'error');
      return;
    }
    if (!window.jsQR && !('BarcodeDetector' in window)) {
      setStatus('receive-status', 'The QR decoder is not available. Reload this installed app once while online.', 'error');
      return;
    }
    const fullscreenPromise = requestDocumentFullscreen();
    stopScanner();
    resetReceiveSession(false);
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      });
      const video = $('camera-video');
      video.srcObject = cameraStream;
      await video.play();
      await fullscreenPromise.catch(() => {});
      try { await screen.orientation?.lock?.('portrait'); } catch { /* Optional. */ }
      $('receiver-screen').classList.remove('hidden');
      $('app-shell').classList.add('hidden');
      scannerActive = true;
      scanCanvasContext = $('scan-canvas').getContext('2d', { willReadFrequently: true });
      barcodeDetector = null;
      if ('BarcodeDetector' in window) {
        try {
          const supported = await window.BarcodeDetector.getSupportedFormats?.();
          if (!supported || supported.includes('qr_code')) barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch { barcodeDetector = null; }
      }
      if (!window.jsQR && !barcodeDetector) throw new Error('This browser has no usable QR scanner. Reopen the installed app after its QR libraries have been cached.');
      lastScanAt = 0;
      scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS;
      scanBusy = false;
      $('receiver-title').textContent = 'Looking for QR Transfer';
      $('receive-progress-title').textContent = 'Align both QR codes inside the guides';
      $('receive-progress-value').textContent = 'Waiting';
      $('receive-progress-bar').style.width = '0%';
      $('receive-progress-detail').textContent = barcodeDetector
        ? 'Using the native multi-QR scanner. New packets are kept; duplicates are ignored.'
        : 'Using the camera decoder. Both QR regions are scanned independently; duplicates are ignored.';
      requestScreenWakeLock();
      scanLoop();
    } catch (error) {
      stopScanner();
      $('app-shell').classList.remove('hidden');
      setStatus('receive-status', error.message || 'Could not start the camera. Check permissions.', 'error');
      await exitDocumentFullscreen();
    }
  }

  function scanLoop(timestamp = 0) {
    if (!scannerActive) return;
    if (timestamp - lastScanAt >= scanIntervalMs && !scanBusy) {
      lastScanAt = timestamp;
      scanBusy = true;
      scanCurrentFrame().catch((error) => console.warn('QR scan frame failed:', error)).finally(() => { scanBusy = false; });
    }
    scanRaf = requestAnimationFrame(scanLoop);
  }

  async function scanCurrentFrame() {
    const video = $('camera-video');
    if (!video.videoWidth || !video.videoHeight) return;
    if (barcodeDetector) {
      try {
        const codes = await barcodeDetector.detect(video);
        const transferCodes = codes.filter((code) => code.rawValue?.startsWith(`${PROTOCOL}|`));
        for (const code of transferCodes) handleQrText(code.rawValue);
        if (transferCodes.length >= 2) return;
      } catch {
        // Fall through to jsQR when the native detector rejects a frame.
      }
    }
    if (!window.jsQR) return;
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    const scale = Math.min(1, 1500 / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = $('scan-canvas');
    canvas.width = width;
    canvas.height = height;
    scanCanvasContext.drawImage(video, 0, 0, width, height);

    // The sender uses two fixed, vertically stacked QR regions. Decode each
    // half independently instead of scanning the whole camera image twice.
    // This halves the pixels processed per jsQR call and avoids masking work.
    const splitY = Math.floor(height / 2);
    const overlap = Math.max(2, Math.round(height * 0.05));
    const lowerY = Math.max(0, splitY - overlap);
    const upperHeight = Math.min(height, splitY + overlap);
    const upperImage = scanCanvasContext.getImageData(0, 0, width, upperHeight);
    const lowerImage = scanCanvasContext.getImageData(0, lowerY, width, height - lowerY);
    const upperCode = window.jsQR(upperImage.data, upperImage.width, upperImage.height, { inversionAttempts: 'dontInvert' });
    const lowerCode = window.jsQR(lowerImage.data, lowerImage.width, lowerImage.height, { inversionAttempts: 'dontInvert' });
    if (upperCode?.data) handleQrText(upperCode.data);
    if (lowerCode?.data && lowerCode.data !== upperCode?.data) handleQrText(lowerCode.data);
  }

  function stopScanner() {
    scannerActive = false;
    if (scanRaf) cancelAnimationFrame(scanRaf);
    scanRaf = null;
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    const video = $('camera-video');
    if (video) { video.pause(); video.srcObject = null; }
    $('receiver-screen').classList.add('hidden');
    decodeWorker?.terminate();
    decodeWorker = null;
    decodeInFlight = false;
    barcodeDetector = null;
    releaseScreenWakeLock();
  }

  // ---------- Packet parsing and transfer collection ----------
  function parseQrPacket(text) {
    const parts = text.split('|');
    if (parts.length !== 7 || parts[0] !== PROTOCOL) return null;
    const [, id, kind, packetIdHex, kHex, blockText, checksum] = parts;
    if (!/^[a-f0-9]{16}$/.test(id) || !/^[MD]$/.test(kind) || !/^[a-f0-9]{8}$/.test(packetIdHex) ||
        !/^[a-f0-9]{8}$/.test(kHex) || !/^[a-f0-9]{8}$/.test(checksum)) return null;
    const k = Number.parseInt(kHex, 16);
    if (!Number.isSafeInteger(k) || k < 1 || k > 100000) return null;
    let block;
    try { block = base64UrlToBytes(blockText); } catch { return null; }
    if (block.length !== BLOCK_SIZE || crc32(block) !== Number.parseInt(checksum, 16)) return null;
    return { id, kind, packetId: Number.parseInt(packetIdHex, 16), k, block };
  }

  function handleQrText(text) {
    if (!text || !text.startsWith(`${PROTOCOL}|`)) return;
    const packet = parseQrPacket(text);
    if (!packet) return;
    if (packet.kind === 'M') {
      handleMetadataPacket(packet);
      return;
    }
    handleDataPacket(packet);
  }

  function handleMetadataPacket(packet) {
    if (receiveMeta && receiveMeta.id !== packet.id) return;
    if (pendingTransferId && pendingTransferId !== packet.id) return;
    try {
      const jsonText = new TextDecoder().decode(packet.block).replace(/\0+$/g, '');
      const meta = JSON.parse(jsonText);
      if (!validateMetadata(meta, packet)) return;
      receiveMeta = meta;
      // Sample roughly twice per sender frame. This provides a retry window
      // without requiring the two device clocks to be synchronized.
      scanIntervalMs = Math.max(35, Math.round(1000 / (meta.fps * 2)));
      pendingTransferId = meta.id;
      pendingK = meta.k;
      $('receiver-title').textContent = meta.name || 'Receiving file';
      $('receive-progress-title').textContent = `${meta.name} · ${formatBytes(meta.size)}`;
      $('receive-progress-detail').textContent = `${meta.encrypted ? 'Password protected' : 'Unencrypted'} · ${meta.profile} profile · collecting unique fountain packets`;
      setStatus('receive-status', `Transfer detected: ${meta.name}. Collecting both QR streams…`, 'success');
      updateReceiveProgress();
      maybeStartDecode();
    } catch {
      // Metadata may be partially occluded; the sender repeats it periodically.
    }
  }

  function validateMetadata(meta, packet) {
    if (!meta || meta.v !== PROTOCOL_VERSION || meta.id !== packet.id || meta.k !== packet.k ||
        meta.blockSize !== BLOCK_SIZE || !Number.isSafeInteger(meta.k) || meta.k < 1 || meta.k > 100000 ||
        !Number.isSafeInteger(meta.payloadSize) || meta.payloadSize < 0 || meta.payloadSize > meta.k * BLOCK_SIZE ||
        meta.k !== Math.max(1, Math.ceil(meta.payloadSize / BLOCK_SIZE)) || !Number.isSafeInteger(meta.size) || meta.size < 0 ||
        typeof meta.name !== 'string' || typeof meta.type !== 'string' || typeof meta.encrypted !== 'boolean' ||
        typeof meta.compressed !== 'boolean' || typeof meta.lossy !== 'boolean' ||
        !/^[a-f0-9]{64}$/.test(meta.sha256 || '') || !Number.isSafeInteger(meta.codedPacketCount) ||
        meta.codedPacketCount < meta.k || !Number.isSafeInteger(meta.packetCount) ||
        meta.packetCount !== meta.codedPacketCount || meta.packetCount % 2 !== 0 ||
        !['reliable', 'balanced', 'fast'].includes(meta.profile) || ![4, 6, 8].includes(meta.fps) ||
        meta.fps !== PROFILE[meta.profile].fps) return false;
    let expectedRepairCount = meta.k >= 4 ? Math.max(4, Math.ceil(meta.k * PROFILE[meta.profile].overhead)) : 0;
    if ((meta.k + expectedRepairCount) % 2 !== 0) expectedRepairCount += 1;
    if (meta.codedPacketCount !== meta.k + expectedRepairCount) return false;
    if (meta.encrypted) {
      try {
        if (meta.iterations !== PBKDF2_ITERATIONS || base64UrlToBytes(meta.salt || '').length !== 16 || base64UrlToBytes(meta.iv || '').length !== 12) return false;
      } catch { return false; }
    }
    if (pendingK !== null && pendingK !== meta.k) return false;
    return true;
  }

  function handleDataPacket(packet) {
    if (receiveMeta && (receiveMeta.id !== packet.id || receiveMeta.k !== packet.k)) return;
    if (pendingTransferId && (pendingTransferId !== packet.id || pendingK !== packet.k)) return;
    pendingTransferId = packet.id;
    pendingK = packet.k;
    if (packet.packetId >= packet.k * 3 + 2) return;
    if (receiveMeta && packet.packetId >= receiveMeta.codedPacketCount) return;
    if (!pendingPackets.has(packet.packetId)) pendingPackets.set(packet.packetId, packet.block);
    if (!receiveMeta) {
      $('receiver-title').textContent = 'QR stream detected';
      $('receive-progress-title').textContent = 'Waiting for transfer details';
      $('receive-progress-value').textContent = `${pendingPackets.size} packets`;
      $('receive-progress-detail').textContent = 'The sender repeats its small transfer header periodically.';
      return;
    }
    receivePackets = pendingPackets;
    updateReceiveProgress();
    maybeStartDecode();
  }

  function updateReceiveProgress() {
    if (!receiveMeta) return;
    const count = receivePackets.size;
    const total = receiveMeta.codedPacketCount;
    const percent = Math.min(99, Math.floor((count / total) * 100));
    $('receive-progress-value').textContent = `${count.toLocaleString()} / ${total.toLocaleString()}`;
    $('receive-progress-bar').style.width = `${percent}%`;
    $('receive-progress-detail').textContent = `${count.toLocaleString()} unique packets collected · ${receiveMeta.k.toLocaleString()} source blocks · duplicates ignored`;
  }

  // ---------- Fountain decoding in a Web Worker ----------
  function maybeStartDecode() {
    if (!receiveMeta || decodeInFlight || recoveredPayload || !scannerActive) return;
    const count = receivePackets.size;
    if (count < receiveMeta.k || count < nextDecodeThreshold) return;
    if (count >= receiveMeta.codedPacketCount && nextDecodeThreshold > count) return;
    if (!('Worker' in window)) {
      setStatus('receive-status', 'This browser does not support background decoding. Update the browser and retry.', 'error');
      return;
    }
    decodeInFlight = true;
    $('receive-progress-title').textContent = 'Decoding fountain packets…';
    try {
      decodeWorker?.terminate();
      decodeWorker = new Worker('./decoder-worker.js');
      decodeWorker.onmessage = (event) => {
        decodeInFlight = false;
        const result = event.data || {};
        if (result.ok && result.buffer) {
          const allBlocks = new Uint8Array(result.buffer);
          recoveredPayload = allBlocks.slice(0, receiveMeta.payloadSize);
          stopScanner();
          finalizeRecoveredPayload();
          return;
        }
        const nextStep = Math.max(8, Math.ceil(receiveMeta.k * 0.025));
        nextDecodeThreshold = Math.min(receiveMeta.codedPacketCount, receivePackets.size + nextStep);
        $('receive-progress-title').textContent = 'Collecting more packets';
        if (result.error) console.warn('Fountain decoder:', result.error);
        if (receivePackets.size >= receiveMeta.codedPacketCount) {
          setStatus('receive-status', 'All packets were collected but the fountain decoder could not solve the stream. Please restart the transfer and check camera focus.', 'error');
        }
      };
      decodeWorker.onerror = (event) => {
        decodeInFlight = false;
        console.error(event.message);
        setStatus('receive-status', 'Background decoding failed. Please restart the receiver.', 'error');
      };
      const packetEntries = [...receivePackets.entries()];
      decodeWorker.postMessage({
        k: receiveMeta.k,
        blockSize: BLOCK_SIZE,
        transferId: receiveMeta.id,
        packetEntries
      });
      nextDecodeThreshold = count + Math.max(8, Math.ceil(receiveMeta.k * 0.025));
    } catch (error) {
      decodeInFlight = false;
      setStatus('receive-status', error.message || 'Could not start the fountain decoder.', 'error');
    }
  }

  async function finalizeRecoveredPayload() {
    if (!receiveMeta || !recoveredPayload || finalizing) return;
    finalizing = true;
    $('app-shell').classList.remove('hidden');
    $('receiver-screen').classList.add('hidden');
    $('retry-decrypt').classList.add('hidden');
    setStatus('receive-status', 'Verifying, decrypting and rebuilding the file…');
    try {
      let payload = recoveredPayload;
      if (receiveMeta.encrypted) {
        const password = $('receive-password').value;
        const key = await deriveAesKey(password, base64UrlToBytes(receiveMeta.salt), receiveMeta.iterations);
        payload = new Uint8Array(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: base64UrlToBytes(receiveMeta.iv), additionalData: metadataAad(receiveMeta), tagLength: 128 },
          key, payload
        ));
      }
      if (receiveMeta.compressed) payload = await streamTransform(payload, 'gzip', 'decompress');
      if (payload.length !== receiveMeta.size) throw new Error('The recovered file size does not match the transfer metadata.');
      const digest = await sha256Hex(payload);
      if (digest !== receiveMeta.sha256) throw new Error('Integrity verification failed. The password may be wrong or the data may be damaged.');
      recoveredBlob = new Blob([payload], { type: receiveMeta.type || 'application/octet-stream' });
      $('complete-title').textContent = 'File recovered';
      $('complete-detail').textContent = `${receiveMeta.name} · ${formatBytes(payload.length)} · SHA-256 verified${receiveMeta.encrypted ? ' · Decrypted' : ''}${receiveMeta.lossy ? ` · WebP quality ${receiveMeta.lossyQuality}%` : ''}`;
      $('app-shell').classList.remove('hidden');
      $('complete-panel').classList.remove('hidden');
      $('download-file').disabled = false;
      $('retry-decrypt').classList.add('hidden');
      $('app-shell').classList.remove('hidden');
      $('receiver-screen').classList.add('hidden');
      setStatus('receive-status', 'Transfer complete. The recovered file passed its integrity check.', 'success');
      await exitDocumentFullscreen();
    } catch (error) {
      console.error(error);
      if (receiveMeta.encrypted) {
        $('complete-title').textContent = 'Password required';
        $('complete-detail').textContent = `${receiveMeta.name} · ${formatBytes(receiveMeta.size)} · Enter the correct password to decrypt this transfer.`;
        $('retry-decrypt').classList.remove('hidden');
        $('complete-panel').classList.remove('hidden');
        setStatus('receive-status', 'Could not decrypt the transfer. Check the password and try again.', 'error');
      } else {
        setStatus('receive-status', error.message || 'Could not rebuild the file.', 'error');
      }
    } finally {
      finalizing = false;
    }
  }

  function downloadRecoveredFile() {
    if (!recoveredBlob || !receiveMeta) return;
    if (currentDownloadUrl) URL.revokeObjectURL(currentDownloadUrl);
    currentDownloadUrl = URL.createObjectURL(recoveredBlob);
    const anchor = document.createElement('a');
    anchor.href = currentDownloadUrl;
    anchor.download = receiveMeta.name || 'qr-transfer-file';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  function resetReceiveSession(clearUi = true) {
    decodeWorker?.terminate();
    decodeWorker = null;
    decodeInFlight = false;
    pendingTransferId = null;
    pendingK = null;
    pendingPackets = new Map();
    receiveMeta = null;
    receivePackets = pendingPackets;
    nextDecodeThreshold = 0;
    recoveredPayload = null;
    recoveredBlob = null;
    finalizing = false;
    if (currentDownloadUrl) URL.revokeObjectURL(currentDownloadUrl);
    currentDownloadUrl = null;
    $('complete-panel').classList.add('hidden');
    $('complete-title').textContent = 'File recovered';
    $('retry-decrypt').classList.add('hidden');
    if (clearUi) setStatus('receive-status', 'Waiting for a sender.');
  }

  function resetReceiver() {
    stopScanner();
    resetReceiveSession(true);
    $('app-shell').classList.remove('hidden');
    showView('receive');
    exitDocumentFullscreen();
  }

  // ---------- Offline app shell ----------
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('Service Worker registration failed:', error));
    });
  }
})();
