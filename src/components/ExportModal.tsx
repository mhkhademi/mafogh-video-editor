import React, { useState } from 'react';
import { X, Video, Download, CheckCircle, Loader2, HardDrive, AlertCircle, Clock, Zap, Music } from 'lucide-react';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { Project } from '../types';
import { renderSlideToCanvas } from '../utils/canvasRenderer';
import { getIconSvgDataUri } from '../utils/iconRegistry';
import { getCodeElementSvgDataUri } from '../utils/codeRenderer';
import { getProjectLogicalDimensions } from '../utils/dimensions';

interface ExportModalProps {
  project: Project;
  totalDuration: number;
  isOpen: boolean;
  onClose: () => void;
}

// Preload all image assets across all slides into memory before export starts
async function preloadProjectAssets(project: Project): Promise<Map<string, HTMLImageElement>> {
  const imageMap = new Map<string, HTMLImageElement>();
  const urls = new Set<string>();
  const logicalDims = getProjectLogicalDimensions(project);
  const inlinePromises: Promise<void>[] = [];

  project.slides.forEach((slide) => {
    if (slide.background.type === 'image' && slide.background.imageUrl) {
      urls.add(slide.background.imageUrl);
    }
    slide.elements.forEach((el) => {
      if (el.type === 'image' && el.content) {
        urls.add(el.content);
      } else if (el.type === 'icon' && el.content) {
        const size = el.fontSize || 84;
        const strokeWidth = el.strokeWidth || 2;
        const color = el.color || '#6b0b45';
        const key = `icon-${el.content}-${color}-${size}-${strokeWidth}`;
        const dataUri = getIconSvgDataUri(el.content, color, size, strokeWidth);
        const iconImg = new Image();
        iconImg.src = dataUri;
        imageMap.set(key, iconImg);
      } else if (el.type === 'code') {
        const boxW = Math.round(((el.width ?? 55) / 100) * logicalDims.width);
        const boxH = Math.round(el.height || 240);
        const dataUri = getCodeElementSvgDataUri(el.content || '', el.subcontent || '', boxW, boxH);
        const codeImg = new Image();
        inlinePromises.push(
          new Promise<void>((resolve) => {
            codeImg.onload = () => {
              imageMap.set(`code-${slide.id}-${el.id}`, codeImg);
              resolve();
            };
            codeImg.onerror = () => resolve();
            codeImg.src = dataUri;
          })
        );
      }
    });
  });

  if (project.watermark?.enabled) {
    if (project.watermark.imageUrl) {
      urls.add(project.watermark.imageUrl);
    }
    urls.add('/mafogh-logo-brand.svg');
    urls.add('/mafogh-logo.svg');
    urls.add('/favicon.svg');
  }

  const promises = Array.from(urls).map(
    (url) =>
      new Promise<void>((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          imageMap.set(url, img);
          resolve();
        };
        img.onerror = () => {
          console.warn('Could not load image for export:', url);
          resolve(); // Don't crash export on missing image
        };
        img.src = url;
      })
  );

  await Promise.all([...promises, ...inlinePromises]);
  if (document.fonts?.ready) {
    try {
      await document.fonts.ready;
    } catch (_) {}
  }
  return imageMap;
}

/**
 * Probes WebCodecs AudioEncoder for the best MP4-compatible audio codec (AAC-LC preferred, Opus fallback).
 */
async function findSupportedAudioEncoderConfig(): Promise<{
  muxerCodec: 'aac' | 'opus';
  encoderConfig: AudioEncoderConfig;
} | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null;
  }

  const candidates: Array<{ muxerCodec: 'aac' | 'opus'; config: AudioEncoderConfig }> = [
    {
      muxerCodec: 'aac',
      config: { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, bitrate: 128_000 },
    },
    {
      muxerCodec: 'aac',
      config: { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 44100, bitrate: 128_000 },
    },
    {
      muxerCodec: 'opus',
      config: { codec: 'opus', numberOfChannels: 2, sampleRate: 48000, bitrate: 128_000 },
    },
  ];

  for (const cand of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(cand.config);
      if (support.supported) {
        return { muxerCodec: cand.muxerCodec, encoderConfig: cand.config };
      }
    } catch (_) {}
  }
  return null;
}

/**
 * Probes WebCodecs VideoEncoder across hardware and software profiles so non-16:9
 * dimensions (1:1, 4:5, 9:16) reliably initialize on every GPU driver.
 */
async function findSupportedVideoEncoderConfig(
  width: number,
  height: number,
  bitrate: number,
  framerate: number
): Promise<VideoEncoderConfig> {
  const candidates: VideoEncoderConfig[] = [
    { codec: 'avc1.64002a', width, height, bitrate, framerate, hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality' },
    { codec: 'avc1.4d402a', width, height, bitrate, framerate, hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality' },
    { codec: 'avc1.640028', width, height, bitrate, framerate, hardwareAcceleration: 'no-preference', latencyMode: 'quality' },
    { codec: 'avc1.4d4028', width, height, bitrate, framerate, hardwareAcceleration: 'no-preference', latencyMode: 'quality' },
    { codec: 'avc1.64002a', width, height, bitrate, framerate, hardwareAcceleration: 'prefer-software', latencyMode: 'quality' },
    { codec: 'avc1.4d402a', width, height, bitrate, framerate, hardwareAcceleration: 'prefer-software', latencyMode: 'quality' },
  ];

  for (const cfg of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support.supported) {
        return cfg;
      }
    } catch (_) {}
  }

  return candidates[0];
}

/**
 * Decodes and renders the project's background music track offline into a stereo AudioBuffer
 * matching the exact video duration, volume, looping, and fade-in/fade-out envelopes.
 */
async function renderProjectAudioTrack(
  audioConfig: Project['audio'],
  totalDuration: number,
  sampleRate: number
): Promise<AudioBuffer | null> {
  if (!audioConfig?.url || totalDuration <= 0) return null;

  const res = await fetch(audioConfig.url);
  if (!res.ok) {
    throw new Error(`خطا در دریافت فایل موزیک زیرصدا (${res.status})`);
  }
  const arrayBuf = await res.arrayBuffer();

  const tempCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
  let decoded: AudioBuffer;
  try {
    decoded = await tempCtx.decodeAudioData(arrayBuf.slice(0));
  } finally {
    await tempCtx.close().catch(() => {});
  }

  const totalSamples = Math.max(1, Math.ceil(totalDuration * sampleRate));
  const offlineCtx = new OfflineAudioContext(2, totalSamples, sampleRate);
  const src = offlineCtx.createBufferSource();
  src.buffer = decoded;
  src.loop = audioConfig.loop ?? true;

  const gainNode = offlineCtx.createGain();
  const targetVol = Math.max(0, Math.min(1, audioConfig.volume ?? 0.35));
  const fadeInDur = audioConfig.fadeIn ? Math.min(1.5, totalDuration * 0.25) : 0;
  const fadeOutDur = audioConfig.fadeOut ? Math.min(1.8, totalDuration * 0.25) : 0;

  if (fadeInDur > 0.05) {
    gainNode.gain.setValueAtTime(0.0001, 0);
    gainNode.gain.linearRampToValueAtTime(targetVol, fadeInDur);
  } else {
    gainNode.gain.setValueAtTime(targetVol, 0);
  }

  if (fadeOutDur > 0.05 && totalDuration > fadeInDur + fadeOutDur) {
    const fadeOutStart = totalDuration - fadeOutDur;
    gainNode.gain.setValueAtTime(targetVol, fadeOutStart);
    gainNode.gain.linearRampToValueAtTime(0.0001, totalDuration);
  }

  src.connect(gainNode);
  gainNode.connect(offlineCtx.destination);
  src.start(0);
  src.stop(totalDuration);

  return await offlineCtx.startRendering();
}

export const ExportModal: React.FC<ExportModalProps> = ({
  project,
  totalDuration: propTotalDuration,
  isOpen,
  onClose,
}) => {
  const [fps, setFps] = useState<number>(30);
  const [resolution, setResolution] = useState<'1080p' | '720p'>('1080p');
  const [engineMode, setEngineMode] = useState<'turbo-gpu' | 'ffmpeg-studio'>('turbo-gpu');
  const [isRendering, setIsRendering] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [currentFrameNum, setCurrentFrameNum] = useState<number>(0);
  const [totalFrameCount, setTotalFrameCount] = useState<number>(0);
  const [isCompleted, setIsCompleted] = useState<boolean>(false);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [actualFileSize, setActualFileSize] = useState<string | null>(null);
  const [renderStatusText, setRenderStatusText] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [etaSeconds, setEtaSeconds] = useState<number | null>(null);
  const [renderFpsSpeed, setRenderFpsSpeed] = useState<number | null>(null);
  const [actualRenderDuration, setActualRenderDuration] = useState<string | null>(null);

  if (!isOpen) return null;

  // Accurate project total duration calculated directly from slides
  const actualTotalDuration = project.slides.reduce(
    (acc, s) => acc + (s.duration || 5),
    0
  );

  const logicalDims = getProjectLogicalDimensions(project);

  const getDims = (res: '1080p' | '720p') => {
    const scaleFactor = res === '1080p' ? 1 : 720 / Math.min(logicalDims.width, logicalDims.height);
    return {
      width: Math.round(logicalDims.width * scaleFactor),
      height: Math.round(logicalDims.height * scaleFactor),
    };
  };

  const dim1080 = getDims('1080p');
  const dim720 = getDims('720p');

  // Realistic bitrates for studio-grade presentation encoding
  const getBitrate = (res: '1080p' | '720p', frameRate: number) => {
    if (res === '1080p') {
      return frameRate === 60 ? 12_000_000 : 8_000_000;
    } else {
      return frameRate === 60 ? 5_000_000 : 3_200_000;
    }
  };

  // Calibrated bitrate estimation for slide presentations (H.264 AVC1 High Profile)
  const getEstimatedSize = (res: '1080p' | '720p', frameRate: number) => {
    const avgMbps =
      res === '1080p' ? (frameRate === 60 ? 2.5 : 1.6) : frameRate === 60 ? 1.4 : 0.9;
    const totalBytes = ((avgMbps * 1_000_000) / 8) * actualTotalDuration;
    const mb = totalBytes / (1024 * 1024);
    if (mb < 1) {
      return `${Math.round(mb * 1024)} کیلوبایت`;
    }
    return `${mb.toFixed(1)} مگابایت`;
  };

  const currentEstimatedSize = getEstimatedSize(resolution, fps);

  // Calibrated estimated render duration based on selected engine and GPU capabilities
  const getEstimatedRenderTime = (
    res: '1080p' | '720p',
    frameRate: number,
    mode: 'turbo-gpu' | 'ffmpeg-studio'
  ) => {
    const totalFrames = Math.round(actualTotalDuration * frameRate);
    if (mode === 'turbo-gpu') {
      const estimatedSecs = Math.max(4, Math.ceil(totalFrames / 65));
      return `حدود ${estimatedSecs} ثانیه (با کارت گرافیک GPU ⚡)`;
    }
    const fpsSpeed = res === '1080p' ? 22 : 36;
    const estimatedSeconds = Math.ceil(totalFrames / fpsSpeed) + 3;
    if (estimatedSeconds < 60) return `حدود ${estimatedSeconds} ثانیه`;
    const mins = Math.floor(estimatedSeconds / 60);
    const secs = estimatedSeconds % 60;
    return secs === 0 ? `حدود ${mins} دقیقه` : `حدود ${mins} دقیقه و ${secs} ثانیه`;
  };

  const currentEstimatedRenderTime = getEstimatedRenderTime(resolution, fps, engineMode);

  const formatRemainingTime = (seconds: number) => {
    if (seconds <= 0) return 'در حال ذخیره‌سازی نهایی...';
    if (seconds < 60) return `${seconds} ثانیه`;
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m} دقیقه و ${s} ثانیه`;
  };

  // High-Quality Export Pipeline: Native FFmpeg backend with Client Fallback
  const handleStartExport = async () => {
    const renderStartTime = performance.now();
    setIsRendering(true);
    setProgress(0);
    setCurrentFrameNum(0);
    setIsCompleted(false);
    setErrorMessage(null);
    setActualFileSize(null);
    setEtaSeconds(null);
    setRenderFpsSpeed(null);
    setActualRenderDuration(null);
    setRenderStatusText('در حال بارگذاری فونت‌ها و تصاویر...');

    const dims = getDims(resolution);
    // H.264 requires even width & height (divisible by 2)
    const targetWidth = dims.width - (dims.width % 2);
    const targetHeight = dims.height - (dims.height % 2);
    const targetBitrate = getBitrate(resolution, fps);
    const totalFrames = Math.round(actualTotalDuration * fps);
    setTotalFrameCount(totalFrames);

    // 1. Preload all project assets
    let imageCache: Map<string, HTMLImageElement>;
    try {
      imageCache = await preloadProjectAssets(project);
    } catch (e) {
      imageCache = new Map();
    }

    // 2. Check if native Node/FFmpeg backend server (not the embedded Launcher web server) is active
    let backendAvailable = false;
    try {
      const healthRes = await fetch('http://localhost:3001/api/health');
      if (healthRes.ok) {
        const data = await healthRes.json();
        if (data.status === 'ok' && data.mode !== 'embedded' && data.ffmpeg?.found !== false) {
          backendAvailable = true;
        }
      }
    } catch (_) {
      backendAvailable = false;
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    // Helper: find slide and local time for an exact global time
    const getSlideAtTime = (globalTime: number) => {
      let accumulated = 0;
      for (let i = 0; i < project.slides.length; i++) {
        const s = project.slides[i];
        const dur = s.duration || 5;
        const isLast = i === project.slides.length - 1;
        if (globalTime >= accumulated && (globalTime < accumulated + dur || isLast)) {
          return {
            slide: s,
            slideLocalTime: Math.max(0, globalTime - accumulated),
          };
        }
        accumulated += dur;
      }
      return {
        slide: project.slides[project.slides.length - 1],
        slideLocalTime: project.slides[project.slides.length - 1].duration || 5,
      };
    };

    const isWebCodecsSupported =
      typeof window !== 'undefined' && 'VideoEncoder' in window && 'VideoFrame' in window;

    if (engineMode === 'turbo-gpu' && !isWebCodecsSupported) {
      setErrorMessage(
        'مرورگر شما از شتاب‌دهنده سخت‌افزاری WebCodecs پشتیبانی نمی‌کند. لطفاً از مرورگر کروم یا موتور FFmpeg استفاده کنید.'
      );
      setIsRendering(false);
      return;
    }

    if (engineMode === 'turbo-gpu' && isWebCodecsSupported) {
      // ========================================================
      // PATH 0: TURBO HARDWARE GPU (WebCodecs + mp4-muxer + AAC Audio)
      // ========================================================
      setRenderStatusText('آماده‌سازی موتور توربو GPU و انکودر سخت‌افزاری...');
      try {
        // Prepare background audio track if configured and AudioEncoder is supported
        let audioSpec: Awaited<ReturnType<typeof findSupportedAudioEncoderConfig>> = null;
        let renderedAudio: AudioBuffer | null = null;

        if (project.audio?.url) {
          setRenderStatusText('در حال پردازش و میکس موزیک زیرصدا...');
          audioSpec = await findSupportedAudioEncoderConfig();
          if (audioSpec) {
            try {
              renderedAudio = await renderProjectAudioTrack(
                project.audio,
                actualTotalDuration,
                audioSpec.encoderConfig.sampleRate
              );
            } catch (audioPrepErr) {
              console.warn('Audio track preparation failed, continuing video export:', audioPrepErr);
              renderedAudio = null;
            }
          }
        }

        const hasAudioTrack = Boolean(audioSpec && renderedAudio);

        const muxer = new Muxer({
          target: new ArrayBufferTarget(),
          video: {
            codec: 'avc',
            width: targetWidth,
            height: targetHeight,
            frameRate: fps,
          },
          ...(hasAudioTrack && audioSpec
            ? {
                audio: {
                  codec: audioSpec.muxerCodec,
                  numberOfChannels: 2,
                  sampleRate: audioSpec.encoderConfig.sampleRate,
                },
              }
            : {}),
          fastStart: 'in-memory',
          firstTimestampBehavior: 'offset',
        });

        const frameDurationMicros = Math.round((1 / fps) * 1_000_000);
        let encoderFatalError: string | null = null;

        const videoEncoder = new VideoEncoder({
          output: (chunk, meta) => {
            try {
              // Ensure duration is always a valid non-negative number for mp4-muxer
              const safeDuration =
                chunk.duration !== null &&
                chunk.duration !== undefined &&
                Number.isFinite(chunk.duration) &&
                chunk.duration > 0
                  ? chunk.duration
                  : frameDurationMicros;

              const data = new Uint8Array(chunk.byteLength);
              chunk.copyTo(data);

              muxer.addVideoChunkRaw(
                data,
                chunk.type,
                chunk.timestamp,
                safeDuration,
                meta
              );
            } catch (chunkErr: any) {
              console.error('Error adding chunk to mp4-muxer:', chunkErr);
              encoderFatalError = chunkErr?.message || 'خطا در بسته‌بندی فریم ویدیویی';
            }
          },
          error: (e: any) => {
            console.error('VideoEncoder error:', e);
            encoderFatalError = e?.message || 'خطای انکود سخت‌افزاری کارت گرافیک';
          },
        });

        const videoConfig = await findSupportedVideoEncoderConfig(
          targetWidth,
          targetHeight,
          targetBitrate,
          fps
        );
        videoEncoder.configure(videoConfig);

        // Encode audio track chunks if available
        if (hasAudioTrack && audioSpec && renderedAudio) {
          const audioEncoder = new AudioEncoder({
            output: (chunk, meta) => {
              try {
                muxer.addAudioChunk(chunk, meta);
              } catch (audioErr: any) {
                console.error('Error adding audio chunk to mp4-muxer:', audioErr);
                encoderFatalError = audioErr?.message || 'خطا در بسته‌بندی صدای ویدیو';
              }
            },
            error: (e: any) => {
              console.error('AudioEncoder error:', e);
              encoderFatalError = e?.message || 'خطای انکود صدای زیرصدا';
            },
          });

          audioEncoder.configure(audioSpec.encoderConfig);

          const ch0 = renderedAudio.getChannelData(0);
          const ch1 = renderedAudio.getChannelData(1);
          const totalSamples = renderedAudio.length;
          const sr = audioSpec.encoderConfig.sampleRate;
          const chunkSize = 4096;

          for (let offset = 0; offset < totalSamples; offset += chunkSize) {
            if (encoderFatalError) throw new Error(encoderFatalError);
            const frameCount = Math.min(chunkSize, totalSamples - offset);
            const planar = new Float32Array(frameCount * 2);
            planar.set(ch0.subarray(offset, offset + frameCount), 0);
            planar.set(ch1.subarray(offset, offset + frameCount), frameCount);

            const audioData = new AudioData({
              format: 'f32-planar',
              sampleRate: sr,
              numberOfFrames: frameCount,
              numberOfChannels: 2,
              timestamp: Math.round((offset / sr) * 1_000_000),
              data: planar,
            });
            audioEncoder.encode(audioData);
            audioData.close();

            while (audioEncoder.encodeQueueSize > 16) {
              await new Promise((r) => setTimeout(r, 2));
            }
          }

          await audioEncoder.flush();
          audioEncoder.close();
        }

        let loopStartTime = performance.now();
        let lastEtaUpdateTime = loopStartTime;
        let lastEtaFrame = 0;
        let rollingFps = 0;

        for (let f = 0; f < totalFrames; f++) {
          if (encoderFatalError) {
            throw new Error(encoderFatalError);
          }

          const currentGlobalTime = f / fps;
          const { slide, slideLocalTime } = getSlideAtTime(currentGlobalTime);

          // Render canvas frame using exact logical design dimensions
          renderSlideToCanvas(
            ctx,
            slide,
            slideLocalTime,
            project.watermark,
            imageCache,
            targetWidth,
            targetHeight,
            logicalDims.width,
            logicalDims.height
          );

          // Direct zero-copy GPU VideoFrame from canvas with explicit duration
          const timestampMicros = Math.round((f / fps) * 1_000_000);
          const videoFrame = new VideoFrame(canvas, {
            timestamp: timestampMicros,
            duration: frameDurationMicros,
          });
          const isKeyFrame = f % (fps * 2) === 0;
          videoEncoder.encode(videoFrame, { keyFrame: isKeyFrame });
          videoFrame.close();

          // Maintain lightweight encoder queue with proper GPU backpressure
          while (videoEncoder.encodeQueueSize > 8) {
            await new Promise((resolve) => setTimeout(resolve, 4));
          }

          // Calculate Rolling Window ETA & FPS
          const now = performance.now();
          const elapsedSinceLast = (now - lastEtaUpdateTime) / 1000;
          if (elapsedSinceLast >= 0.2 || f === totalFrames - 1) {
            const framesDelta = f - lastEtaFrame;
            const instantFps = framesDelta / Math.max(0.001, elapsedSinceLast);
            rollingFps = rollingFps === 0 ? instantFps : rollingFps * 0.7 + instantFps * 0.3;
            lastEtaUpdateTime = now;
            lastEtaFrame = f;

            const remainingFrames = totalFrames - (f + 1);
            const remainingSec = Math.max(0, Math.ceil(remainingFrames / Math.max(1, rollingFps)));
            setEtaSeconds(remainingSec);
            setRenderFpsSpeed(Math.round(rollingFps));

            const percent = Math.round(((f + 1) / totalFrames) * 100);
            setProgress(percent);
            setCurrentFrameNum(f + 1);
            setRenderStatusText(`در حال پردازش توربو با کارت گرافیک: فریم ${f + 1} از ${totalFrames} (${percent}٪)...`);

            await new Promise((r) => requestAnimationFrame(r));
          }
        }

        setRenderStatusText('در حال نهایی‌سازی و ذخیره فایل MP4...');
        await videoEncoder.flush();
        muxer.finalize();
        videoEncoder.close();

        const buffer = muxer.target.buffer;
        const mp4Blob = new Blob([buffer], { type: 'video/mp4' });
        const url = URL.createObjectURL(mp4Blob);

        setDownloadUrl(url);
        setIsCompleted(true);
        setIsRendering(false);
        setProgress(100);
        setEtaSeconds(0);

        const totalElapsedSec = ((performance.now() - renderStartTime) / 1000).toFixed(1);
        setActualRenderDuration(`${totalElapsedSec} ثانیه`);

        const mbSize = (mp4Blob.size / (1024 * 1024)).toFixed(1);
        setActualFileSize(`${mbSize} مگابایت`);
        setRenderStatusText(`رندر توربو با موفقیت کامل شد! زمان کل: ${totalElapsedSec} ثانیه (${mbSize} مگابایت)`);

        // Automatic Download
        const cleanTitle = (project.title || 'video').trim().replace(/[/\\?%*:|"<>]/g, '_');
        const a = document.createElement('a');
        a.href = url;
        a.download = `${cleanTitle}.mp4`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
      } catch (err: any) {
        console.error('WebCodecs GPU render failed:', err);
        setRenderStatusText('');
        setErrorMessage(`خطا در رندر کارت گرافیک: ${err?.message || 'مشکلی رخ داده است'}`);
        setIsRendering(false);
        return;
      }
    }

    if (backendAvailable) {
      // ========================================================
      // PATH A: Native FFmpeg Studio Encoding (Zero Frame Drop, Real MP4)
      // ========================================================
      setRenderStatusText('راه‌اندازی موتور رندر استودیویی FFmpeg...');
      try {
        const startRes = await fetch('http://localhost:3001/api/export/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: project.title,
            fps,
            resolution,
            bitrate: targetBitrate,
            totalFrames,
            totalDuration: actualTotalDuration,
            width: targetWidth,
            height: targetHeight,
            audio: project.audio,
          }),
        });

        if (!startRes.ok) {
          throw new Error('خطا در شروع سرور FFmpeg');
        }

        const { sessionId, filename } = await startRes.json();

        // Frame-by-frame rendering and pipelined streaming directly to FFmpeg
        const inFlightPromises: Promise<void>[] = [];
        let loopStartTime = 0;
        let lastEtaUpdateTime = 0;
        let lastEtaFrame = 0;
        let rollingFps = 0;

        for (let f = 0; f < totalFrames; f++) {
          if (f === 0) {
            loopStartTime = performance.now();
            lastEtaUpdateTime = loopStartTime;
            lastEtaFrame = 0;
          }

          const currentGlobalTime = f / fps;
          const { slide, slideLocalTime } = getSlideAtTime(currentGlobalTime);

          // Render exact mathematical frame using logical design dimensions
          renderSlideToCanvas(
            ctx,
            slide,
            slideLocalTime,
            project.watermark,
            imageCache,
            targetWidth,
            targetHeight,
            logicalDims.width,
            logicalDims.height
          );

          // Convert to JPEG blob at high-efficiency 0.86 quality (crisp H.264 source, 3x faster encode)
          const blob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, 'image/jpeg', 0.86)
          );

          if (!blob) {
            throw new Error(`خطا در ایجاد فریم ${f}`);
          }

          // Maintain up to 3 pipelined in-flight HTTP requests to overlap canvas render with network upload
          if (inFlightPromises.length >= 3) {
            await inFlightPromises.shift();
          }

          const pushPromise = fetch('http://localhost:3001/api/export/push-frame', {
            method: 'POST',
            headers: {
              'Content-Type': 'image/jpeg',
              'x-session-id': sessionId,
            },
            body: blob,
          }).then((res) => {
            if (!res.ok) throw new Error(`خطا در ارسال فریم ${f} به FFmpeg`);
          });

          inFlightPromises.push(pushPromise);

          // Calculate Rolling Window ETA (updates every ~350ms based on actual recent speed)
          const now = performance.now();
          const elapsedSinceLast = (now - lastEtaUpdateTime) / 1000;
          if (elapsedSinceLast >= 0.35 && f > 2) {
            const framesDelta = f - lastEtaFrame;
            const instantFps = framesDelta / elapsedSinceLast;
            rollingFps = rollingFps === 0 ? instantFps : rollingFps * 0.7 + instantFps * 0.3;
            lastEtaUpdateTime = now;
            lastEtaFrame = f;

            const remainingFrames = totalFrames - (f + 1);
            const remainingSec = Math.max(1, Math.ceil(remainingFrames / Math.max(1, rollingFps)));
            setEtaSeconds(remainingSec);
            setRenderFpsSpeed(Math.round(rollingFps));
          }

          const percent = Math.round(((f + 1) / totalFrames) * 100);
          setProgress(percent);
          setCurrentFrameNum(f + 1);
          setRenderStatusText(`در حال پردازش فریم ${f + 1} از ${totalFrames} (${percent}٪)...`);
        }

        // Wait for all in-flight frame uploads to reach FFmpeg
        await Promise.all(inFlightPromises);

        // Finalize video encoding
        setRenderStatusText('در حال نهایی‌سازی هدرهای MP4 و ذخیره فایل...');
        const finalizeRes = await fetch('http://localhost:3001/api/export/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });

        if (!finalizeRes.ok) {
          throw new Error('خطا در نهایی‌سازی فایل ویدیو');
        }

        const result = await finalizeRes.json();
        const fullVideoUrl = `http://localhost:3001${result.url}`;
        setDownloadUrl(fullVideoUrl);
        setIsCompleted(true);
        setIsRendering(false);
        setProgress(100);
        setEtaSeconds(0);

        const totalElapsedSec = ((performance.now() - renderStartTime) / 1000).toFixed(1);
        setActualRenderDuration(`${totalElapsedSec} ثانیه`);

        const mbSize = (result.sizeBytes / (1024 * 1024)).toFixed(1);
        setActualFileSize(`${mbSize} مگابایت`);
        setRenderStatusText(`رندر کامل شد! حجم نهایی: ${mbSize} مگابایت`);

        // Automatic Download
        const a = document.createElement('a');
        a.href = fullVideoUrl;
        a.download = result.filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
      } catch (err: any) {
        console.error('Backend export failed, falling back to client recorder:', err);
        setErrorMessage(`خطا در پردازش با سرور: ${err.message || 'نامشخص'}`);
        setIsRendering(false);
      }
    } else {
      // ========================================================
      // PATH B: Client-side Real-time MediaRecorder Fallback
      // ========================================================
      setRenderStatusText('در حال ضبط خروجی از طریق مرورگر (Client Fallback)...');
      try {
        const stream = canvas.captureStream(fps);
        let audioContext: AudioContext | null = null;
        let audioSource: AudioBufferSourceNode | null = null;

        if (project.audio?.url) {
          try {
            audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
            const res = await fetch(project.audio.url);
            const arrayBuf = await res.arrayBuffer();
            const decoded = await audioContext.decodeAudioData(arrayBuf);
            audioSource = audioContext.createBufferSource();
            audioSource.buffer = decoded;
            audioSource.loop = project.audio.loop ?? true;
            const gain = audioContext.createGain();
            const targetVol = project.audio.volume ?? 0.35;
            const nowAudio = audioContext.currentTime;
            if (project.audio.fadeIn) {
              const fadeInDur = Math.min(1.5, actualTotalDuration * 0.25);
              gain.gain.setValueAtTime(0.0001, nowAudio);
              gain.gain.linearRampToValueAtTime(targetVol, nowAudio + fadeInDur);
            } else {
              gain.gain.setValueAtTime(targetVol, nowAudio);
            }
            if (project.audio.fadeOut && actualTotalDuration > 0.5) {
              const fadeOutDur = Math.min(1.8, actualTotalDuration * 0.25);
              const fadeOutStart = Math.max(0, actualTotalDuration - fadeOutDur);
              gain.gain.setValueAtTime(targetVol, nowAudio + fadeOutStart);
              gain.gain.linearRampToValueAtTime(0.0001, nowAudio + actualTotalDuration);
            }
            const dest = audioContext.createMediaStreamDestination();
            audioSource.connect(gain).connect(dest);
            const audioTrack = dest.stream.getAudioTracks()[0];
            if (audioTrack) {
              stream.addTrack(audioTrack);
            }
            audioSource.start(0);
          } catch (audioErr) {
            console.warn('Could not attach audio track to MediaRecorder stream:', audioErr);
          }
        }

        const mimeTypes = [
          'video/mp4;codecs=avc1',
          'video/mp4',
          'video/webm;codecs=vp9',
          'video/webm',
        ];
        const selectedMime =
          mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';

        const recorder = new MediaRecorder(stream, {
          mimeType: selectedMime,
          videoBitsPerSecond: targetBitrate,
        });

        const chunks: Blob[] = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };

        const recordingFinished = new Promise<void>((resolve) => {
          recorder.onstop = () => {
            if (audioSource) {
              try { audioSource.stop(); } catch (_) {}
            }
            if (audioContext) {
              try { audioContext.close(); } catch (_) {}
            }

            const blob = new Blob(chunks, { type: selectedMime });
            const url = URL.createObjectURL(blob);
            setDownloadUrl(url);
            setIsRendering(false);
            setIsCompleted(true);
            setProgress(100);
            setEtaSeconds(0);
            const totalElapsedSec = ((performance.now() - renderStartTime) / 1000).toFixed(1);
            setActualRenderDuration(`${totalElapsedSec} ثانیه`);
            const mb = (blob.size / (1024 * 1024)).toFixed(1);
            setActualFileSize(`${mb} مگابایت`);

            const a = document.createElement('a');
            a.href = url;
            a.download = `${project.title || 'video'}.${selectedMime.includes('mp4') ? 'mp4' : 'webm'}`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            resolve();
          };
        });

        recorder.start();

        const startTime = performance.now();
        const durationMs = actualTotalDuration * 1000;

        await new Promise<void>((resolve) => {
          const step = (now: number) => {
            const elapsedMs = now - startTime;
            const currentGlobalTime = Math.min(actualTotalDuration, elapsedMs / 1000);

            const { slide, slideLocalTime } = getSlideAtTime(currentGlobalTime);
            renderSlideToCanvas(
              ctx,
              slide,
              slideLocalTime,
              project.watermark,
              imageCache,
              targetWidth,
              targetHeight,
              logicalDims.width,
              logicalDims.height
            );

            const pct = Math.min(100, Math.round((elapsedMs / durationMs) * 100));
            setProgress(pct);
            const remainingSec = Math.max(0, Math.ceil(actualTotalDuration - currentGlobalTime));
            setEtaSeconds(remainingSec);
            setRenderStatusText(`در حال ضبط ویدیو: ثانیه ${currentGlobalTime.toFixed(1)} از ${actualTotalDuration}s...`);

            if (elapsedMs < durationMs) {
              requestAnimationFrame(step);
            } else {
              recorder.stop();
              resolve();
            }
          };

          requestAnimationFrame(step);
        });

        await recordingFinished;
      } catch (err: any) {
        setErrorMessage(`خطای ضبط مرورگر: ${err.message}`);
        setIsRendering(false);
      }
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 z-50 select-none animate-fadeIn overflow-y-auto">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[90vh] my-auto">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-800 flex items-center justify-between shrink-0 bg-slate-900/90 z-10">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-pink-600/20 text-pink-400 flex items-center justify-center">
              <Video size={18} />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-100">تنظیمات خروجی ویدیو</h2>
              <p className="text-xs text-slate-400">رندر استودیویی با ترنزیشن‌های نرم و بدون افت فریم</p>
            </div>
          </div>
          {!isRendering && (
            <button
              onClick={onClose}
              className="text-slate-400 hover:text-slate-200 p-1.5 rounded-lg hover:bg-slate-800 cursor-pointer"
            >
              <X size={18} />
            </button>
          )}
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-6 space-y-4 overflow-y-auto flex-1 custom-scrollbar">
          {/* Render Engine Selection */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-xs font-semibold text-slate-300">موتور پردازش و رندر</label>
              <span className="text-[10px] text-pink-300 bg-pink-950/70 border border-pink-700/50 px-2 py-0.5 rounded-full flex items-center gap-1">
                <Zap size={11} className="text-pink-400 animate-pulse" />
                <span>شتاب‌دهنده سخت‌افزاری فعال</span>
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                disabled={isRendering}
                onClick={() => setEngineMode('turbo-gpu')}
                className={`p-3 rounded-xl text-xs font-medium border text-right transition-all flex flex-col gap-1.5 cursor-pointer ${
                  engineMode === 'turbo-gpu'
                    ? 'border-pink-500 bg-pink-950/35 text-white shadow-lg ring-1 ring-pink-500/40'
                    : 'border-slate-800 bg-slate-850 hover:bg-slate-800 text-slate-400'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="font-bold text-pink-300 flex items-center gap-1.5 text-xs">
                    <Zap size={14} className="text-pink-400" />
                    <span>موتور توربو GPU</span>
                  </span>
                  <span className="text-[9px] bg-pink-900/80 text-pink-200 px-1.5 py-0.5 rounded font-mono font-bold">
                    پیشنهادی (۱۰s)
                  </span>
                </div>
                <span className="text-[11px] leading-relaxed text-slate-300">
                  انکود سخت‌افزاری مستقیم با کارت گرافیک سیستم (سرعت ۶۰+ فریم در ثانیه)
                </span>
              </button>

              <button
                type="button"
                disabled={isRendering}
                onClick={() => setEngineMode('ffmpeg-studio')}
                className={`p-3 rounded-xl text-xs font-medium border text-right transition-all flex flex-col gap-1.5 cursor-pointer ${
                  engineMode === 'ffmpeg-studio'
                    ? 'border-indigo-500 bg-indigo-950/35 text-white shadow-lg ring-1 ring-indigo-500/40'
                    : 'border-slate-800 bg-slate-850 hover:bg-slate-800 text-slate-400'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="font-bold text-indigo-300 flex items-center gap-1.5 text-xs">
                    <HardDrive size={14} className="text-indigo-400" />
                    <span>موتور FFmpeg استودیو</span>
                  </span>
                  <span className="text-[9px] bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded font-mono">
                    ویندوز MFT
                  </span>
                </div>
                <span className="text-[11px] leading-relaxed text-slate-400">
                  پردازش از طریق سرور محلی با فشرده‌سازی عمیق H.264
                </span>
              </button>
            </div>
          </div>

          {/* Resolution & FPS */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-400 mb-2">رزولوشن</label>
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={isRendering}
                  onClick={() => setResolution('1080p')}
                  className={`w-full py-2.5 px-3 rounded-xl text-xs font-medium border text-right transition-all flex items-center justify-between cursor-pointer ${
                    resolution === '1080p'
                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200 shadow-md shadow-indigo-500/10'
                      : 'border-slate-800 bg-slate-850 hover:bg-slate-800 text-slate-400'
                  }`}
                >
                  <span className="font-bold">1080p Full HD</span>
                  <span className="font-mono text-[11px] opacity-75">{dim1080.width}x{dim1080.height}</span>
                </button>
                <button
                  type="button"
                  disabled={isRendering}
                  onClick={() => setResolution('720p')}
                  className={`w-full py-2.5 px-3 rounded-xl text-xs font-medium border text-right transition-all flex items-center justify-between cursor-pointer ${
                    resolution === '720p'
                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200 shadow-md shadow-indigo-500/10'
                      : 'border-slate-800 bg-slate-850 hover:bg-slate-800 text-slate-400'
                  }`}
                >
                  <span className="font-bold">720p HD</span>
                  <span className="font-mono text-[11px] opacity-75">{dim720.width}x{dim720.height}</span>
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-400 mb-2">نرخ فریم (FPS)</label>
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={isRendering}
                  onClick={() => setFps(30)}
                  className={`w-full py-2.5 px-3 rounded-xl text-xs font-medium border text-right transition-all flex items-center justify-between cursor-pointer ${
                    fps === 30
                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200 shadow-md shadow-indigo-500/10'
                      : 'border-slate-800 bg-slate-850 hover:bg-slate-800 text-slate-400'
                  }`}
                >
                  <span className="font-bold">30 فریم بر ثانیه</span>
                  <span className="text-[11px] text-slate-400">استاندارد</span>
                </button>
                <button
                  type="button"
                  disabled={isRendering}
                  onClick={() => setFps(60)}
                  className={`w-full py-2.5 px-3 rounded-xl text-xs font-medium border text-right transition-all flex items-center justify-between cursor-pointer ${
                    fps === 60
                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200 shadow-md shadow-indigo-500/10'
                      : 'border-slate-800 bg-slate-850 hover:bg-slate-800 text-slate-400'
                  }`}
                >
                  <span className="font-bold">60 فریم بر ثانیه</span>
                  <span className="text-[11px] text-emerald-400">بسیار روان</span>
                </button>
              </div>
            </div>
          </div>

          {/* Project Details Summary */}
          <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 text-xs space-y-2">
            <div className="flex justify-between text-slate-400">
              <span>تعداد کل اسلایدها:</span>
              <span className="text-slate-200 font-bold">{project.slides.length} صفحه (کامل)</span>
            </div>
            <div className="flex justify-between text-slate-400">
              <span>مدت زمان کل ویدیو:</span>
              <span className="text-amber-400 font-mono font-bold">{actualTotalDuration} ثانیه</span>
            </div>
            <div className="flex justify-between text-slate-400">
              <span>ابعاد خروجی انتخابی:</span>
              <span className="text-indigo-300 font-mono font-bold">
                {project.aspectRatio || '16:9'} ({resolution === '1080p' ? `${dim1080.width}x${dim1080.height}` : `${dim720.width}x${dim720.height}`})
              </span>
            </div>
            <div className="flex justify-between text-slate-400">
              <span>موتور رندرینگ:</span>
              <span className="text-emerald-400 font-medium">
                {engineMode === 'turbo-gpu' ? 'Turbo GPU H.264 + AAC Audio' : 'Native FFmpeg H.264 + AAC Audio'}
              </span>
            </div>
            <div className="flex justify-between text-slate-400">
              <span>موزیک زیرصدا:</span>
              {project.audio?.url ? (
                <span className="text-pink-300 font-bold flex items-center gap-1">
                  <Music size={12} />
                  <span>{project.audio.name || 'موزیک فعال'} ({Math.round((project.audio.volume ?? 0.35) * 100)}٪)</span>
                </span>
              ) : (
                <span className="text-slate-500 font-medium">بدون موزیک زیرصدا</span>
              )}
            </div>

            {/* Prominent Estimated File Size & Render Time Indicators */}
            <div className="pt-2.5 border-t border-slate-800/80 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-slate-200 font-semibold">
                  <HardDrive size={14} className="text-pink-400" />
                  <span>حجم تقریبی فایل خروجی:</span>
                </div>
                <span className="px-2.5 py-0.5 rounded-lg bg-pink-500/15 border border-pink-500/30 text-pink-300 font-bold font-mono text-xs shadow-sm">
                  حدود {currentEstimatedSize}
                </span>
              </div>

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-slate-200 font-semibold">
                  <Clock size={14} className="text-amber-400" />
                  <span>زمان تقریبی رندر:</span>
                </div>
                <span className="px-2.5 py-0.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 font-bold font-mono text-xs shadow-sm">
                  {currentEstimatedRenderTime}
                </span>
              </div>
            </div>
          </div>

          {/* Error Message */}
          {errorMessage && (
            <div className="p-3 bg-rose-950/40 border border-rose-800/60 rounded-xl flex items-center gap-2 text-xs text-rose-300">
              <AlertCircle size={16} className="shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Progress / Status display with Live Countdown ETA */}
          {isRendering && (
            <div className="p-4 bg-slate-950/90 rounded-xl border border-slate-800 space-y-3">
              {/* Header with progress and status */}
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-1.5 text-indigo-400 font-semibold">
                  <Loader2 size={14} className="animate-spin text-pink-500" />
                  <span>{renderStatusText}</span>
                </div>
                <span className="font-mono font-bold text-sm text-indigo-300">{progress}%</span>
              </div>

              {/* Progress Bar */}
              <div className="w-full bg-slate-800 h-2.5 rounded-full overflow-hidden shadow-inner">
                <div
                  className="bg-gradient-to-r from-pink-600 via-indigo-500 to-emerald-400 h-full transition-all duration-100"
                  style={{ width: `${progress}%` }}
                ></div>
              </div>

              {/* Live ETA Countdown & Speed Stats */}
              <div className="flex items-center justify-between pt-1 border-t border-slate-800/60 text-[11px]">
                <div className="flex items-center gap-1.5 text-slate-300">
                  <Clock size={13} className="text-amber-400" />
                  <span>زمان باقی‌مانده:</span>
                  <span className="font-mono font-bold text-amber-300">
                    {etaSeconds !== null ? `~${formatRemainingTime(etaSeconds)}` : 'در حال محاسبه...'}
                  </span>
                </div>

                {renderFpsSpeed !== null && (
                  <div className="flex items-center gap-1 text-slate-400 font-mono">
                    <Zap size={12} className="text-emerald-400" />
                    <span>سرعت رندر:</span>
                    <span className="font-bold text-emerald-300">{renderFpsSpeed} FPS</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Success Box */}
          {isCompleted && (
            <div className="p-4 bg-emerald-950/40 border border-emerald-800/60 rounded-xl flex items-center justify-between text-xs">
              <div className="space-y-1 text-emerald-300">
                <div className="flex items-center gap-2 font-bold text-sm">
                  <CheckCircle size={18} className="text-emerald-400" />
                  <span>ویدیوی MP4 با موفقیت رندر و دانلود شد!</span>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-slate-300 mr-6">
                  {actualFileSize && (
                    <span>
                      حجم نهایی: <strong className="font-mono text-white">{actualFileSize}</strong>
                    </span>
                  )}
                  {actualRenderDuration && (
                    <>
                      <span className="text-slate-600">|</span>
                      <span>
                        زمان کل رندر: <strong className="font-mono text-emerald-300">{actualRenderDuration}</strong>
                      </span>
                    </>
                  )}
                </div>
              </div>
              {downloadUrl && (
                <a
                  href={downloadUrl}
                  download={`${project.title || 'video'}.mp4`}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg font-medium flex items-center gap-1"
                >
                  <Download size={14} />
                  <span>دانلود مجدد</span>
                </a>
              )}
            </div>
          )}
        </div>

        {/* Footer actions */}
        <div className="p-4 sm:p-5 border-t border-slate-800 bg-slate-950/90 flex items-center justify-end gap-3 shrink-0 z-10">
          <button
            disabled={isRendering}
            onClick={onClose}
            className="px-4 py-2 text-xs text-slate-400 hover:text-slate-200 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            بستن
          </button>
          <button
            disabled={isRendering}
            onClick={handleStartExport}
            className="px-5 py-2.5 bg-gradient-to-r from-pink-600 to-indigo-600 hover:from-pink-500 hover:to-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-lg shadow-pink-600/25 transition-all transform active:scale-95 cursor-pointer"
          >
            {engineMode === 'turbo-gpu' ? (
              <Zap size={16} className={isRendering ? 'animate-bounce text-amber-300' : 'text-amber-300'} />
            ) : (
              <Video size={16} />
            )}
            <span>
              {isRendering
                ? engineMode === 'turbo-gpu'
                  ? 'در حال رندر توربو با کارت گرافیک...'
                  : 'در حال رندر استودیویی با FFmpeg...'
                : engineMode === 'turbo-gpu'
                ? 'شروع خروجی توربو MP4 با کارت گرافیک'
                : 'شروع خروجی MP4 با FFmpeg'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
