# QR Transfer

A browser-only Progressive Web App for offline optical file transfer. The sender turns a file into a looping stream of large QR codes; the receiver scans the screen or a saved video and reconstructs the file.

## Features in this prototype

- English interface.
- No server or account is used for file transfer.
- Optional password encryption. An empty password deliberately means **no encryption**. Passwords are used exactly as entered (including spaces); no minimum or maximum length is imposed by the UI.
- Gzip compression when it makes the file smaller and the browser supports `CompressionStream`.
- PBKDF2-HMAC-SHA-256 key derivation (250,000 iterations) and AES-256-GCM authenticated encryption when a password is supplied.
- Reed–Solomon erasure recovery with 8 data symbols + 2 parity symbols per group. Any 8 of the 10 QR frames in a group can reconstruct that group.
- Continuous looping display. The receiver accumulates unique frames across passes.
- Camera receiving and scanning of animated GIF / exported WebM or MP4 videos.
- SHA-256 end-to-end integrity verification.
- PWA service worker caches the app and QR libraries for later offline use.

## Run it

The camera API and service workers require a secure context. Use HTTPS when hosting, or `localhost` for local testing.

```bash
python -m http.server 8000
```

Then open `http://localhost:8000/` on the computer. For phones, deploy this folder to any static HTTPS host (for example GitHub Pages, Netlify, or Cloudflare Pages). Install the PWA while online and wait for the service worker installation to complete. The app shell and QR libraries are stored on the device so the installed app can launch and operate offline. No network is used to transfer file contents.

No build step or backend is required.

## How to use

1. Open QR Transfer on both devices.
2. On the sender, choose a file. Optionally enter a password. Leave the password blank for an unencrypted transfer.
3. Press **Prepare QR stream** and keep the animated QR screen visible.
4. On the receiver, enter the same password (or leave it blank), then select **Use camera** and point the camera at the sender screen. Alternatively, select a previously exported video.
5. The receiver collects frames over repeated loops, rebuilds the file, checks SHA-256, then offers a download.

The sender also has **Export 1 loop** where the browser supports `MediaRecorder`. The receiver can select that video and loops it during scanning.

## Protocol notes

- QR payloads use QR Code Model 2 with error correction level L to maximize payload capacity. Frames are rendered at 1000 × 1000 pixels with a four-module quiet zone.
- Each source group contains 8 fixed-size data blocks (2,050 bytes each). Two parity blocks are generated using a systematic Reed–Solomon code over GF(256), for an (10,8) code. Any 8 distinct symbols recover all 8 data blocks.
- The QR code itself also has its own built-in Reed–Solomon protection against visual damage; the app-level (10,8) code protects against missing entire frames.
- A compact header is repeated at the start of each loop. Data frames are independent and include a transfer ID, group number and symbol index.
- The live sender refreshes a small nonce suffix on each loop, varying the QR pattern without changing the packet data.

## Current prototype limitations

- The app must be installed while online once so the browser can download the PWA shell and its QR libraries to local storage. After that, sending and receiving work offline. File contents never go to the CDN; only static JavaScript libraries are fetched during installation/update.
- The sender and receiver must remain open while transferring. The receiver needs to see the repeated header at the start of a loop before accepting data frames.
- Video export depends on browser `MediaRecorder` and `canvas.captureStream()` support. Live on-screen transfer works without video export.
- Browser memory is used to process the whole file. Very large files may exceed memory limits on some phones; there is intentionally no artificial application-level file-size limit.
- Optical transfer is inherently slower than Wi-Fi or USB. The default QR frame interval is about 150 ms (~6.7 frames per second). Focus, brightness, screen refresh, camera quality and viewing distance affect the real-world rate.
- This prototype uses PBKDF2 rather than Argon2id because PBKDF2 is natively available through Web Crypto. Use a strong passphrase for sensitive files. A blank password is explicitly unencrypted.
- The unencrypted mode provides no confidentiality. The encrypted mode authenticates the payload and protocol metadata with AES-GCM.

## Third-party libraries

- `qrcode-generator` 1.4.4 — MIT license — loaded from jsDelivr and cached by the service worker.
- `jsQR` 1.4.0 — Apache-2.0 license — loaded from jsDelivr and cached by the service worker.
