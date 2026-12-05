/**
 * ScannerEngine - 웹 바코드 스캔 추상화 모듈 (v17)
 *
 * 특징:
 * 1. 네이티브 BarcodeDetector 지원 기기:
 *    - 축소 캔버스(qrbox)를 거치지 않고 getUserMedia 고해상도 원본 <video> 전체 프레임을
 *      BarcodeDetector.detect(video)로 직접 인식하여 작은 바코드 선명도 확보
 *    - 다중 후면 카메라 스마트폰에서 고정초점 보조 렌즈가 잘못 선택된 경우,
 *      기존 스트림을 안전하게 먼저 종료한 뒤 연속 자동초점(continuous AF) 지원 후면 카메라로 자동 전환
 * 2. BarcodeDetector 미지원 기기(iOS Safari 등):
 *    - 기존 Html5Qrcode 소프트웨어 디코더 방식으로 자동 안전 대체(Fallback)
 * 3. 잘못된 번호 인식(Ghost read) 방지: EAN-13 및 EAN-8 체크디지트 사전 필터링
 * 4. 동일 바코드 반복 인식 방지: 쿨다운(cooldownMs, 기본 1500ms) 디바운싱
 * 5. 문자열 타입 엄격 보존: 앞자리 0 누락 방지
 */

let EngineUtils = null;
if (typeof Utils !== 'undefined') {
  EngineUtils = Utils;
} else if (typeof require !== 'undefined') {
  EngineUtils = require('./utils.js').Utils;
}

class ScannerEngine {
  constructor(options = {}) {
    this.targetElementId = options.targetElementId || 'scanner-reader';
    this.fps = options.fps || 12;
    this.qrbox = options.qrbox || { width: 260, height: 160 };
    this.cooldownMs = options.cooldownMs || 1500;
    this.validateCheckDigit = options.validateCheckDigit !== false; // 기본 true
    this.useDirectVideoDetector = options.useDirectVideoDetector !== false; // 지원 시 기본 true
    this.onScanSuccess = options.onScanSuccess || (() => {});
    this.onScanError = options.onScanError || (() => {});

    this.html5QrCode = null;
    this.nativeDetector = null;
    this.directStream = null;
    this.directVideoEl = null;
    this.directTimer = null;
    this.directBusy = false;
    this.verifiedRearDeviceId = null; // 동일 세션 내 연속 AF 검증된 후면 카메라 ID 캐시
    this.activeMode = null;           // 'direct' | 'html5qrcode'
    this.isScanning = false;
    this.lastScannedCode = null;
    this.lastScannedTimestamp = 0;
  }

  /**
   * 브라우저 환경 및 카메라, 네이티브 BarcodeDetector 지원 상태 진단
   */
  static async diagnoseEnvironment() {
    const report = {
      isHttps: (typeof location !== 'undefined') ? (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') : false,
      hasMediaDevices: !!(typeof navigator !== 'undefined' && navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
      hasBarcodeDetector: (typeof window !== 'undefined' && 'BarcodeDetector' in window),
      supportedFormats: [],
      cameraCount: 0,
      cameras: []
    };

    if (report.hasBarcodeDetector && typeof window.BarcodeDetector.getSupportedFormats === 'function') {
      try {
        report.supportedFormats = await window.BarcodeDetector.getSupportedFormats();
      } catch (e) {
        console.warn('BarcodeDetector 포맷 조회 실패:', e);
      }
    }

    if (report.hasMediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoInputs = devices.filter(d => d.kind === 'videoinput');
        report.cameraCount = videoInputs.length;
        report.cameras = videoInputs.map(v => ({ id: v.deviceId, label: v.label || 'Camera' }));
      } catch (e) {
        console.warn('카메라 장치 목록 조회 실패:', e);
      }
    }

    return report;
  }

  /**
   * 네이티브 BarcodeDetector 직접 인식 사용 가능 여부 확인
   */
  async canUseDirectVideoDetector_() {
    if (!this.useDirectVideoDetector) return null;
    if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return null;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return null;
    }

    const desiredFormats = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(supported) && supported.length > 0) {
          const matched = desiredFormats.filter(f => supported.includes(f));
          return matched.length > 0 ? matched : null;
        }
      }
      return desiredFormats;
    } catch (_) {
      return null;
    }
  }

  /**
   * 스캔 시작 (네이티브 직접 인식 우선 -> 미지원 기기는 Html5Qrcode 자동 대체)
   */
  async start() {
    if (this.isScanning) return;

    const directFormats = await this.canUseDirectVideoDetector_();
    if (directFormats) {
      try {
        await this.startDirectVideo_(directFormats);
        return;
      } catch (directErr) {
        console.warn('[ScannerEngine] 직접 영상 인식 시작 실패, Html5Qrcode 대체 시도:', directErr);
        await this.stopDirectVideo_();
        if (typeof Html5Qrcode === 'undefined') {
          throw directErr;
        }
      }
    }

    await this.startHtml5Qrcode_();
  }

  /**
   * [기본 경로] BarcodeDetector.detect(video) 원본 영상 직접 인식 및 연속 AF 후면 카메라 자동 선택
   */
  async startDirectVideo_(activeFormats) {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const openRearStream = async (exactDeviceId) => {
      const candidates = exactDeviceId
        ? [
            { audio: false, video: { deviceId: { exact: exactDeviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } } },
            { audio: false, video: { deviceId: { exact: exactDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } } },
            { audio: false, video: { deviceId: { exact: exactDeviceId } } }
          ]
        : [
            { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, focusMode: { ideal: 'continuous' } } },
            { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
            { audio: false, video: { facingMode: 'environment' } }
          ];
      let lastErr = null;
      for (let i = 0; i < candidates.length; i++) {
        try {
          const s = await navigator.mediaDevices.getUserMedia(candidates[i]);
          if (s) return s;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('후면 카메라 스트림을 열 수 없습니다.');
    };

    if (this.directStream || this.directVideoEl) {
      await this.stopDirectVideo_();
      await sleep(60);
    }

    try {
      this.nativeDetector = new window.BarcodeDetector({ formats: activeFormats });

      let stream = null;
      // 이전 스캔에서 이미 연속 AF가 검증된 후면 카메라가 있으면 우선 사용 (연속 스캔 즉시 오픈)
      if (this.verifiedRearDeviceId) {
        try {
          stream = await openRearStream(this.verifiedRearDeviceId);
        } catch (_) {
          this.verifiedRearDeviceId = null;
          stream = null;
        }
      }

      if (!stream) {
        stream = await openRearStream(null);
      }

      let track = stream.getVideoTracks()[0];
      let caps = (track && typeof track.getCapabilities === 'function') ? (track.getCapabilities() || {}) : {};
      const hasContinuous = (c) => Boolean(c && Array.isArray(c.focusMode) && c.focusMode.includes('continuous'));
      const hasSingleShot = (c) => Boolean(c && Array.isArray(c.focusMode) && c.focusMode.includes('single-shot'));

      if (hasContinuous(caps)) {
        const curId = (typeof track.getSettings === 'function' && track.getSettings()?.deviceId) || null;
        if (curId) this.verifiedRearDeviceId = curId;
      } else if (!this.verifiedRearDeviceId && typeof navigator.mediaDevices.enumerateDevices === 'function') {
        // 기본 environment가 고정초점 보조 렌즈(예: 초광각)를 반환한 경우에만
        // 기존 스트림을 먼저 완전히 종료한 후 연속 AF를 지원하는 후면 카메라를 자동 탐색
        const initialId = (typeof track.getSettings === 'function' && track.getSettings()?.deviceId) || '';
        let rearCandidates = [];
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          rearCandidates = devices
            .filter(d =>
              d.kind === 'videoinput' &&
              d.deviceId &&
              d.deviceId !== initialId &&
              /back|rear|environment|후면/i.test(d.label || '')
            )
            .sort((a, b) => {
              const aPrimary = /\bcamera2?\s*0\b/i.test(a.label || '') ? 0 : 1;
              const bPrimary = /\bcamera2?\s*0\b/i.test(b.label || '') ? 0 : 1;
              return aPrimary - bPrimary;
            });
        } catch (_) {
          rearCandidates = [];
        }

        if (rearCandidates.length > 0) {
          stream.getTracks().forEach(t => t.stop());
          stream = null;
          track = null;
          await sleep(80);

          let singleShotFallbackId = null;

          for (let i = 0; i < rearCandidates.length; i++) {
            const candId = rearCandidates[i].deviceId;
            let candStream = null;
            try {
              candStream = await openRearStream(candId);
              const candTrack = candStream.getVideoTracks()[0];
              const candCaps = (candTrack && typeof candTrack.getCapabilities === 'function') ? (candTrack.getCapabilities() || {}) : {};
              if (hasContinuous(candCaps)) {
                stream = candStream;
                track = candTrack;
                caps = candCaps;
                this.verifiedRearDeviceId = candId;
                break;
              }
              if (!singleShotFallbackId && hasSingleShot(candCaps)) {
                singleShotFallbackId = candId;
              }
              candStream.getTracks().forEach(t => t.stop());
              await sleep(60);
            } catch (_) {
              if (candStream) {
                candStream.getTracks().forEach(t => t.stop());
                await sleep(60);
              }
            }
          }

          // 모든 후보가 continuous를 보고하지 않은 경우: single-shot 지원 후보 또는 원래 후면 카메라로 안전 복귀
          if (!stream) {
            const fallbackId = singleShotFallbackId || initialId || null;
            stream = await openRearStream(fallbackId);
            track = stream.getVideoTracks()[0];
            caps = (track && typeof track.getCapabilities === 'function') ? (track.getCapabilities() || {}) : {};
          }
        }
      }

      this.directStream = stream;

      // 지원 범위 내에서 자동초점(continuous -> single-shot 순) 적용
      if (track && typeof track.applyConstraints === 'function') {
        if (hasContinuous(caps)) {
          try {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          } catch (_) {}
        } else if (hasSingleShot(caps)) {
          try {
            await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
          } catch (_) {}
        }
      }

      // <video> 직접 마운트 (축소 캔버스 미사용)
      if (typeof document !== 'undefined') {
        const container = document.getElementById(this.targetElementId);
        if (!container) {
          throw new Error(`스캐너 영역(#${this.targetElementId})을 찾을 수 없습니다.`);
        }
        container.innerHTML = '';
        const videoEl = document.createElement('video');
        videoEl.setAttribute('playsinline', 'true');
        videoEl.setAttribute('muted', 'true');
        videoEl.playsInline = true;
        videoEl.muted = true;
        videoEl.autoplay = true;
        videoEl.style.width = '100%';
        videoEl.style.maxHeight = '300px';
        videoEl.style.objectFit = 'cover';
        videoEl.style.display = 'block';
        videoEl.srcObject = stream;
        container.appendChild(videoEl);
        this.directVideoEl = videoEl;

        await new Promise((resolve, reject) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          videoEl.onloadedmetadata = done;
          setTimeout(done, 1500);
          videoEl.onerror = (e) => { if (!settled) { settled = true; reject(e); } };
        });
        try { await videoEl.play(); } catch (_) {}
      }

      this.activeMode = 'direct';
      this.isScanning = true;
      this.directBusy = false;

      const intervalMs = Math.max(60, Math.round(1000 / (this.fps || 12)));
      const scanTick = async () => {
        if (!this.isScanning || !this.nativeDetector) return;
        const v = this.directVideoEl;
        if (v && (v.readyState === undefined || v.readyState >= 2) && !this.directBusy) {
          this.directBusy = true;
          try {
            const results = await this.nativeDetector.detect(v);
            if (Array.isArray(results) && results.length > 0 && this.isScanning) {
              for (let i = 0; i < results.length; i++) {
                const raw = results[i] && results[i].rawValue;
                if (raw) {
                  this.handleDecodedText(raw, results[i]);
                }
              }
            }
          } catch (detectErr) {
            this.onScanError(detectErr?.message || String(detectErr));
          } finally {
            this.directBusy = false;
          }
        }
        if (this.isScanning) {
          this.directTimer = setTimeout(scanTick, intervalMs);
        }
      };
      this.directTimer = setTimeout(scanTick, intervalMs);
    } catch (err) {
      await this.stopDirectVideo_();
      throw new Error(`카메라 시작 실패: ${err.message || err}`);
    }
  }

  /**
   * [대체 경로] BarcodeDetector 미지원 기기용 Html5Qrcode 스캔
   */
  async startHtml5Qrcode_() {
    if (typeof Html5Qrcode === 'undefined') {
      throw new Error('Html5Qrcode 라이브러리가 로드되지 않았습니다.');
    }

    this.html5QrCode = new Html5Qrcode(this.targetElementId);

    const config = {
      fps: this.fps || 10,
      qrbox: this.qrbox,
      experimentalFeatures: {
        useBarCodeDetectorIfSupported: true
      }
    };

    if (typeof Html5QrcodeSupportedFormats !== 'undefined') {
      config.formatsToSupport = [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.UPC_E,
        Html5QrcodeSupportedFormats.CODE_128
      ];
    }

    try {
      await this.html5QrCode.start(
        { facingMode: 'environment' },
        config,
        (decodedText, decodedResult) => {
          this.handleDecodedText(decodedText, decodedResult);
        },
        (errorMessage) => {
          this.onScanError(errorMessage);
        }
      );
      this.activeMode = 'html5qrcode';
      this.isScanning = true;
    } catch (err) {
      this.isScanning = false;
      this.html5QrCode = null;
      throw new Error(`카메라 시작 실패: ${err.message || err}`);
    }
  }

  async stopDirectVideo_() {
    this.isScanning = false;
    this.directBusy = false;
    if (this.directTimer) {
      clearTimeout(this.directTimer);
      this.directTimer = null;
    }
    if (this.directStream) {
      try {
        this.directStream.getTracks().forEach(t => t.stop());
      } catch (_) {}
      this.directStream = null;
    }
    if (this.directVideoEl) {
      try {
        this.directVideoEl.pause?.();
        this.directVideoEl.srcObject = null;
      } catch (_) {}
      this.directVideoEl = null;
    }
    if (typeof document !== 'undefined') {
      const container = document.getElementById(this.targetElementId);
      if (container) container.innerHTML = '';
    }
    this.nativeDetector = null;
  }

  /**
   * 디코딩 결과 필터링 및 디바운스
   */
  handleDecodedText(rawText, decodedResult) {
    if (!rawText) return;
    const cleanCode = String(rawText).trim();
    const now = Date.now();

    // 1. 동일 바코드 반복 인식 방지 (Cooldown 디바운스)
    if (cleanCode === this.lastScannedCode && (now - this.lastScannedTimestamp < this.cooldownMs)) {
      return;
    }

    // 2. 잘못된 번호 인식 방지: EAN-13 및 EAN-8 체크디지트 검사
    if (this.validateCheckDigit && cleanCode.length === 13 && EngineUtils?.validateEAN13) {
      const checkRes = EngineUtils.validateEAN13(cleanCode);
      if (!checkRes.valid) {
        console.warn(`[ScannerEngine] 잘못된 EAN-13 체크디지트 감지(Ghost read 차단): ${cleanCode}`, checkRes.error);
        return;
      }
    } else if (this.validateCheckDigit && cleanCode.length === 8 && EngineUtils?.validateEAN8) {
      const checkRes = EngineUtils.validateEAN8(cleanCode);
      if (!checkRes.valid) {
        console.warn(`[ScannerEngine] 잘못된 EAN-8 체크디지트 감지(Ghost read 차단): ${cleanCode}`, checkRes.error);
        return;
      }
    }

    this.lastScannedCode = cleanCode;
    this.lastScannedTimestamp = now;

    // 성공 콜백 호출
    this.onScanSuccess(cleanCode, decodedResult);
  }

  /**
   * 스캔 중지
   */
  async stop() {
    if (this.activeMode === 'direct' || this.directStream || this.directVideoEl) {
      this.activeMode = null;
      await this.stopDirectVideo_();
      return;
    }
    if (!this.isScanning || !this.html5QrCode) return;
    try {
      await this.html5QrCode.stop();
      this.html5QrCode.clear();
    } catch (e) {
      console.warn('[ScannerEngine] 스캐너 중지 알림:', e);
    } finally {
      this.isScanning = false;
      this.activeMode = null;
      this.html5QrCode = null;
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ScannerEngine };
}
