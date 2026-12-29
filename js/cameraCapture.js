/**
 * Live Device Camera Capture Controller (cameraCapture.js)
 * Uses MediaDevices.getUserMedia() to capture high-resolution prescription photos
 * directly from a laptop webcam or mobile rear/front camera, with:
 * - Multi-camera device switching (safe DOM options)
 * - Document framing guide
 * - Capture preview + baked 90° rotation (no clipping) + Retake before scanning
 * - Automatic shutter focus & stream/track cleanup on close
 * - Graceful fallback to native file/camera picker if camera access is unavailable
 */

export class CameraCaptureModal {
  constructor({ onCapture, onFallbackFilePicker, onToast }) {
    this.onCapture = onCapture;
    this.onFallbackFilePicker = onFallbackFilePicker;
    this.onToast = onToast;

    this.stream = null;
    this.devices = [];
    this.activeDeviceId = '';
    this.facingMode = 'environment';
    this.capturedDataUrl = null;

    this.dialog = document.getElementById('camera-dialog');
    this.video = document.getElementById('camera-video');
    this.canvas = document.getElementById('camera-canvas');
    this.previewImg = document.getElementById('camera-preview-img');

    this.liveStage = document.getElementById('camera-live-stage');
    this.reviewStage = document.getElementById('camera-review-stage');
    this.errorStage = document.getElementById('camera-error-stage');
    this.errorTitle = document.getElementById('camera-error-title');
    this.errorMessage = document.getElementById('camera-error-message');
    this.loadingBadge = document.getElementById('camera-loading-badge');
    this.flashOverlay = document.getElementById('camera-flash');

    this.deviceSelect = document.getElementById('camera-device-select');
    this.deviceSelectWrap = document.getElementById('camera-device-wrap');
    this.btnFlip = document.getElementById('btn-camera-flip');
    this.btnClose = document.getElementById('btn-close-camera');
    this.btnShutter = document.getElementById('btn-camera-shutter');
    this.btnRetake = document.getElementById('btn-camera-retake');
    this.btnRotatePreview = document.getElementById('btn-camera-rotate');
    this.btnUsePhoto = document.getElementById('btn-camera-use');
    this.btnFallback = document.getElementById('btn-camera-fallback');
    this.btnFallbackInline = document.getElementById('btn-camera-fallback-inline');
    this.btnRetry = document.getElementById('btn-camera-retry');

    this._bindEvents();
  }

  _bindEvents() {
    this.btnClose?.addEventListener('click', () => this.close());
    this.dialog?.addEventListener('close', () => this.stopStream());
    this.dialog?.addEventListener('cancel', () => this.stopStream());

    this.btnShutter?.addEventListener('click', () => this.captureFrame());
    this.btnRetake?.addEventListener('click', () => this.retake());
    this.btnRotatePreview?.addEventListener('click', () => this.rotatePreview());
    this.btnUsePhoto?.addEventListener('click', () => this.confirmCapture());
    this.btnRetry?.addEventListener('click', () => this.startCamera());
    this.btnFallback?.addEventListener('click', () => {
      this.close();
      this.onFallbackFilePicker?.();
    });
    this.btnFallbackInline?.addEventListener('click', () => {
      this.close();
      this.onFallbackFilePicker?.();
    });

    this.btnFlip?.addEventListener('click', async () => {
      if (this.devices.length > 1) {
        const idx = this.devices.findIndex((d) => d.deviceId === this.activeDeviceId);
        const next = this.devices[(idx + 1) % this.devices.length];
        this.activeDeviceId = next.deviceId;
        if (this.deviceSelect) this.deviceSelect.value = this.activeDeviceId;
      } else {
        this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
        this.activeDeviceId = '';
      }
      await this.startCamera();
    });

    this.deviceSelect?.addEventListener('change', async (e) => {
      this.activeDeviceId = e.target.value;
      await this.startCamera();
    });

    // Keyboard shortcut: Spacebar captures when live stage is visible
    this.dialog?.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !this.liveStage.classList.contains('hidden') && !this.btnShutter.disabled) {
        if (document.activeElement?.tagName !== 'SELECT' && document.activeElement?.tagName !== 'BUTTON') {
          e.preventDefault();
          this.captureFrame();
        }
      }
    });
  }

  _setStage(stage) {
    this.liveStage.classList.toggle('hidden', stage !== 'live');
    this.reviewStage.classList.toggle('hidden', stage !== 'review');
    this.errorStage.classList.toggle('hidden', stage !== 'error');
  }

  async open() {
    this.capturedDataUrl = null;
    this._setStage('live');

    if (!this.dialog.open) {
      this.dialog.showModal();
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._showError(
        'Live camera not supported in this browser context',
        'Your browser requires a secure context (localhost or HTTPS) to access the live camera. You can still use your device photo picker below.'
      );
      return;
    }

    await this.startCamera();
  }

  close() {
    this.stopStream();
    if (this.dialog?.open) {
      this.dialog.close();
    }
  }

  stopStream() {
    if (this.stream) {
      this.stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      });
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
    }
  }

  async _refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      this.devices = all.filter((d) => d.kind === 'videoinput');

      const currentTrack = this.stream?.getVideoTracks()?.[0];
      const trackSettings = currentTrack?.getSettings?.() || {};
      if (trackSettings.deviceId) {
        this.activeDeviceId = trackSettings.deviceId;
      }

      if (this.devices.length > 1) {
        this.deviceSelectWrap.classList.remove('hidden');
        this.btnFlip.classList.remove('hidden');
        this.deviceSelect.replaceChildren();
        this.devices.forEach((d, idx) => {
          const opt = document.createElement('option');
          opt.value = d.deviceId;
          opt.textContent = d.label || `Camera ${idx + 1}`;
          opt.selected = d.deviceId === this.activeDeviceId;
          this.deviceSelect.appendChild(opt);
        });
      } else {
        this.deviceSelectWrap.classList.add('hidden');
        this.btnFlip.classList.add('hidden');
      }
    } catch {
      // Ignore device enumeration errors
    }
  }

  async startCamera() {
    this.stopStream();
    this._setStage('live');
    this.loadingBadge.classList.remove('hidden');
    this.btnShutter.disabled = true;

    const buildVideoConstraints = (useIdealFacing) => {
      const c = {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      };
      if (this.activeDeviceId) {
        c.deviceId = { exact: this.activeDeviceId };
      } else if (useIdealFacing) {
        c.facingMode = { ideal: this.facingMode };
      }
      return c;
    };

    try {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: buildVideoConstraints(true),
          audio: false,
        });
      } catch (firstErr) {
        if (firstErr.name === 'OverconstrainedError' || firstErr.name === 'ConstraintNotSatisfiedError') {
          this.activeDeviceId = '';
          this.stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
        } else {
          throw firstErr;
        }
      }

      this.video.srcObject = this.stream;
      await this.video.play();

      if (!this.video.videoWidth) {
        await new Promise((resolve) => {
          const onMeta = () => {
            this.video.removeEventListener('loadedmetadata', onMeta);
            resolve();
          };
          this.video.addEventListener('loadedmetadata', onMeta);
          setTimeout(resolve, 1000);
        });
      }

      this.loadingBadge.classList.add('hidden');
      this.btnShutter.disabled = false;
      // Focus the Capture button so Spacebar captures instead of closing modal
      this.btnShutter.focus();

      await this._refreshDevices();
    } catch (err) {
      this.stopStream();
      this.loadingBadge.classList.add('hidden');

      let title = 'Unable to access your camera';
      let msg = 'Could not start the camera stream. You can try again or choose a photo from your device.';

      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        title = 'Camera permission was blocked';
        msg = 'Allow camera access in your browser address bar and click "Try Again", or use the device photo picker below.';
      } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        title = 'No camera detected on this device';
        msg = 'We could not find an attached webcam or camera. You can still upload a prescription photo using the button below.';
      } else if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
        title = 'Camera is currently in use';
        msg = 'Another app or browser tab may be using your camera. Close it and click "Try Again".';
      }

      this._showError(title, msg);
    }
  }

  _showError(title, message) {
    this.errorTitle.textContent = title;
    this.errorMessage.textContent = message;
    this._setStage('error');
    this.btnFallback?.focus();
  }

  captureFrame() {
    if (!this.video || !this.video.videoWidth) {
      this.onToast?.('Camera is still initializing — please wait a moment.');
      return;
    }

    this.flashOverlay.classList.add('active');
    setTimeout(() => this.flashOverlay.classList.remove('active'), 180);

    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    this.canvas.width = w;
    this.canvas.height = h;
    const ctx = this.canvas.getContext('2d');
    ctx.drawImage(this.video, 0, 0, w, h);

    this.capturedDataUrl = this.canvas.toDataURL('image/jpeg', 0.94);

    // Pause live camera while reviewing so the camera LED turns off
    this.stopStream();
    this.previewImg.src = this.capturedDataUrl;
    this._setStage('review');
    this.btnUsePhoto?.focus();
  }

  /**
   * Bake 90° clockwise rotation directly into the captured bitmap so corners never clip
   */
  async rotatePreview() {
    if (!this.capturedDataUrl) return;
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = this.capturedDataUrl;
    });

    const outW = img.naturalHeight;
    const outH = img.naturalWidth;
    this.canvas.width = outW;
    this.canvas.height = outH;
    const ctx = this.canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.save();
    ctx.translate(outW / 2, outH / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    ctx.restore();

    this.capturedDataUrl = this.canvas.toDataURL('image/jpeg', 0.94);
    this.previewImg.src = this.capturedDataUrl;
  }

  async retake() {
    this.capturedDataUrl = null;
    await this.startCamera();
  }

  confirmCapture() {
    if (!this.capturedDataUrl) return;
    const finalDataUrl = this.capturedDataUrl;
    this.close();
    this.onCapture?.(finalDataUrl);
  }
}
