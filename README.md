# QR Transfer v0.3 — Dual Stream

QR Transfer is an installable, browser-based file transfer app. It moves data optically between two screens, without Bluetooth pairing, a shared Wi-Fi network, cloud storage, accounts or an internet connection during transfer.

## What's in v0.3

- **Dual-stream sender:** two standard square QR codes fill the smartphone screen vertically. Each region displays the complete packet sequence. The lower region is shifted by exactly `N / 2` positions relative to the upper region.
- **Simultaneous refresh:** both QR codes change together at 4, 6 or 8 frames per second, depending on the selected profile. There is no staggered update.
- **Repeated metadata preamble:** transfer metadata is shown in both positions at the beginning of each loop and periodically during the stream, so a receiver joining mid-transfer does not have to wait for a whole loop.
- **Global systematic LT fountain code:** fixed-size source blocks are sent systematically, followed by deterministic repair packets. The receiver combines useful packets across repeated loops and uses inactivation decoding to recover missing source blocks.
- **Two-region receiver:** uses the browser's native multi-QR detector when available. Otherwise, it scans the upper and lower camera-image regions independently with jsQR.
- **Continuous, adaptive sampling:** the camera is sampled independently of the sender clock. After reading metadata, the receiver targets approximately two samples per sender frame. It deduplicates packet IDs and retains only new packets.
- **Optional lossy image step:** supported static JPEG, PNG, HEIC/HEIF and BMP images can be converted to WebP with a user-selected quality setting. The original file is never changed. Animated GIF/APNG, SVG, WebP, video, audio, PDF and office formats are not offered for lossy conversion.
- **Optional password encryption:** blank means unencrypted. Any non-empty password is used exactly as entered; the UI imposes no minimum or maximum length.
- **Lossless gzip where useful**, AES-256-GCM authenticated encryption when a password is supplied, per-packet CRC32, and final SHA-256 verification.
- **No intermediate GIF/video workflow:** the sender displays the live dual QR stream and the receiver uses the camera. The only file saved is the file reconstructed by the receiver.
- **Offline PWA:** the app shell, QR encoder, QR decoder and fountain decoder worker are cached during installation/update. After the Service Worker has completed installation, transfers do not need internet access.

## Run and install

The camera API and Service Workers require a secure context. Deploy the `qr-transfer-pwa` folder to a static HTTPS host (for example GitHub Pages), or run a local test server:

```bash
python -m http.server 8000
```

Then open `http://localhost:8000/` on the same computer.

On Android, open the HTTPS site in Chrome and choose **Install app**. On iPhone, open the site in Safari, tap **Share**, then **Add to Home Screen**. The first installation/update must be online so the Service Worker can cache the app and its QR libraries. Once installation has completed, subsequent launches and transfers work without internet access.

## How to use

### Send

1. Open **Send a file** and select a file.
2. Optionally enable **Reduce image size** for a supported static image, then adjust quality. The image is converted to WebP only when the result is smaller.
3. Optionally enter a shared password. Leave it empty for an unencrypted transfer.
4. Choose Reliable, Balanced or Fast.
5. Start the transfer. The sender switches to a fullscreen display containing two large, vertically stacked standard QR codes.
6. Keep the entire screen visible, preferably in portrait orientation, with brightness high.

### Receive

1. Open **Receive a file** on the other device.
2. Enter the same password, or leave it empty if the sender did.
3. Tap **Open camera and scan** and grant camera permission.
4. Align the sender's entire screen inside the camera view. The receiver scans the upper and lower QR regions independently, keeps new packet IDs, and ignores duplicates.
5. After reconstruction, decryption/decompression and SHA-256 verification, tap **Save file**.

## Protocol outline

- Each QR carries a fixed-size, base64url-encoded 700-byte block, a fixed-width transfer ID, packet ID, source-block count and CRC32. Data and metadata packets have the same payload length, so every QR in a transfer uses the same version and module geometry.
- QR Code Model 2, error correction level L. The encoder selects a version from the fixed packet length; all packets in one transfer therefore have identical geometry.
- Systematic source packets and repair packets are interleaved in the display order so both screen regions carry a useful mixture. The repair count is adjusted by one when needed so the packet list is always even, without adding dummy filler frames. With `N` packets, `shift = N / 2`: on each data frame, the upper QR shows sequence item `i` and the lower QR shows `(i + shift) mod N`. The two QR regions update simultaneously. For the first half of a cycle, the two regions show complementary packets; for the second half, the same pairs are repeated in reverse positions. This means either region independently presents every packet during a full cycle, while the receiver deduplicates the repeats. Metadata is repeated in both positions as a short control preamble.
- Source blocks are sent as systematic degree-1 LT packets. Repair packets use a deterministic robust-soliton degree distribution and a deterministic transfer-ID/packet-ID seed, so the receiver can regenerate the same XOR neighbourhood without a seed table.
- The receiver runs inactivation decoding in a Web Worker. It collects packets over repeated display loops; it does not require sender and receiver clocks to be synchronized.
- Packet CRC32 rejects malformed QR payloads. AES-GCM authenticates encrypted data and metadata. SHA-256 verifies the final reconstructed file bytes.

## Transfer profiles

| Profile | Sender refresh | Initial repair overhead |
|---|---:|---:|
| Reliable | 4 frames/s | 100% |
| Balanced | 6 frames/s | 85% |
| Fast | 8 frames/s | 65% |

These are initial engineering presets, not measured performance guarantees. Actual throughput and number of loops depend on QR readability, camera focus, screen brightness, distance, device/browser performance and packet loss. The receiver targets approximately two camera samples per sender frame after it has read the metadata; actual sampling is limited by the camera and decoder performance.

## Lossy image conversion

The optional image quality slider converts supported static JPEG, PNG, HEIC/HEIF and BMP images to WebP using the browser's canvas encoder. APNG is detected and excluded so animation is not silently discarded. A lower quality value usually produces a smaller image. If WebP is unsupported, conversion fails with a message; if the WebP result is not smaller than the source, QR Transfer sends the original image instead. The transferred file is named with a `.webp` extension when conversion is applied.

This feature is deliberately not exposed for animated images or formats where a generic lossy conversion could silently discard important structure (for example multi-page PDF or office documents). Video/audio transcoding is not implemented in this version.

## Security notes

- No password means **no encryption**; anyone who captures the stream can reconstruct the file.
- A non-empty password uses PBKDF2-HMAC-SHA-256 with 250,000 iterations to derive an AES-256-GCM key. The salt and IV are random per transfer.
- There is no application-level password length restriction. Very long passwords can still be limited by the device/browser's available memory and processing time.
- Use a strong, memorable passphrase for sensitive files. PBKDF2 is used because it is available through the Web Crypto API without another external dependency.

## Practical limitations

- Camera receiving requires HTTPS (or localhost for development) and camera permission.
- Keep both apps open during transfer. The screen wake lock is requested where supported.
- Very large files can exceed available memory on mobile browsers because the current prototype buffers the transformed payload and packet list. The current protocol also validates a maximum of 100,000 source blocks (about 70 MB before compression); real-world limits may be lower on some phones.
- The sender assumes a portrait smartphone display. It attempts to lock orientation where supported; otherwise rotate the device manually to portrait.
- The receiver uses `BarcodeDetector` when the browser supports QR multi-detection. Otherwise, jsQR decodes the upper and lower halves of the camera image independently.
- The project has been checked with static syntax validation and simulated fountain-decoder tests. Cross-device camera performance still needs real Android/iPhone testing.

## Third-party libraries

- `qrcode-generator` 1.4.4 — MIT License — QR Code Model 2 encoder.
- `jsQR` 1.4.0 — Apache-2.0 License — QR Code decoder.

The two libraries are loaded as ordered deferred scripts and cached by the Service Worker during installation. The fountain decoder is implemented locally in `decoder-worker.js`.
