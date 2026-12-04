// Voice changer DSP: pitch and formant shifting, offline, on a mono Float32Array.
//
// How it works:
//   pitch × p, formants × f, same length, in two steps:
//   1. TD-PSOLA on the original: pitch × (p / f), length × f.
//      PSOLA moves pitch without moving formants.
//   2. Resample by f (play faster): pitch, formants × f, length ÷ f.
//   Result: pitch × p, formants × f, original length.
(function (global) {
  "use strict";

  /** Pitch period (in samples) per hop, or 0 for unvoiced/silent frames. */
  function trackPitch(x, sr, hop) {
    // Analyse at ~half rate to keep it fast on phones.
    const dec = sr > 30000 ? 2 : 1;
    const n = Math.floor(x.length / dec);
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < dec; k++) s += x[i * dec + k];
      y[i] = s / dec;
    }
    const dsr = sr / dec;
    const minLag = Math.floor(dsr / 500);
    const maxLag = Math.ceil(dsr / 65);
    const win = Math.floor(dsr * 0.035);
    const dhop = Math.max(1, Math.floor(hop / dec));

    // Global level, to tell silence from quiet speech.
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(y[i]));
    const silence = (peak * 0.04) ** 2 * win;

    const periods = [];
    for (let start = 0; start + win + maxLag < n; start += dhop) {
      let e0 = 0;
      for (let i = 0; i < win; i++) e0 += y[start + i] * y[start + i];
      if (e0 < silence) { periods.push(0); continue; }
      let best = 0, bestLag = 0;
      for (let lag = minLag; lag <= maxLag; lag++) {
        let r = 0, e1 = 0;
        for (let i = 0; i < win; i++) {
          const b = y[start + i + lag];
          r += y[start + i] * b;
          e1 += b * b;
        }
        const nr = r / Math.sqrt(e0 * e1 + 1e-12);
        if (nr > best) { best = nr; bestLag = lag; }
      }
      // Prefer the shortest lag that is nearly as good (avoids octave errors).
      if (best > 0.55) {
        for (let lag = minLag; lag < bestLag; lag++) {
          let r = 0, e1 = 0;
          for (let i = 0; i < win; i++) {
            const b = y[start + i + lag];
            r += y[start + i] * b;
            e1 += b * b;
          }
          if (r / Math.sqrt(e0 * e1 + 1e-12) > best * 0.92 && bestLag % lag < 3) { bestLag = lag; break; }
        }
        periods.push(bestLag * dec);
      } else {
        periods.push(0);
      }
    }
    // Median-of-3 smoothing removes single-frame glitches.
    const out = periods.slice();
    for (let i = 1; i < periods.length - 1; i++) {
      const a = [periods[i - 1], periods[i], periods[i + 1]].sort((m, q) => m - q);
      out[i] = a[1];
    }
    return out;
  }

  /** Analysis marks: one per pitch period, snapped to the local peak. */
  function pitchMarks(x, sr, periods, hop) {
    const unvoiced = Math.round(sr * 0.006);
    const marks = [];
    let t = 0;
    while (t < x.length) {
      const fi = Math.min(periods.length - 1, Math.floor(t / hop));
      const T = periods.length ? periods[Math.max(0, fi)] : 0;
      if (T > 0) {
        // Snap to the biggest peak in the next period window.
        let best = t, bv = -Infinity;
        const lo = Math.max(0, Math.round(t - T * 0.25));
        const hi = Math.min(x.length - 1, Math.round(t + T * 0.25));
        for (let i = lo; i <= hi; i++) if (x[i] > bv) { bv = x[i]; best = i; }
        if (marks.length && best <= marks[marks.length - 1].pos) best = marks[marks.length - 1].pos + 1;
        marks.push({ pos: best, period: T, voiced: true });
        t = best + T;
      } else {
        marks.push({ pos: t, period: unvoiced, voiced: false });
        t += unvoiced;
      }
    }
    return marks;
  }

  /** TD-PSOLA: change pitch by pitchFactor and length by timeFactor. */
  function psola(x, sr, pitchFactor, timeFactor) {
    const hop = Math.round(sr * 0.005);
    const periods = trackPitch(x, sr, hop);
    const marks = pitchMarks(x, sr, periods, hop);
    const outLen = Math.round(x.length * timeFactor);
    const out = new Float32Array(outLen);
    const weight = new Float32Array(outLen);
    if (!marks.length) return out;

    let s = 0;
    let k = 0;
    while (s < outLen) {
      const ta = s / timeFactor;
      while (k + 1 < marks.length && Math.abs(marks[k + 1].pos - ta) <= Math.abs(marks[k].pos - ta)) k++;
      const m = marks[k];
      const T = m.period;
      // Two-period Hann-windowed grain around the analysis mark.
      for (let i = -T; i < T; i++) {
        const src = m.pos + i;
        const dst = Math.round(s) + i;
        if (src < 0 || src >= x.length || dst < 0 || dst >= outLen) continue;
        const w = 0.5 + 0.5 * Math.cos(Math.PI * i / T);
        out[dst] += x[src] * w;
        weight[dst] += w;
      }
      s += m.voiced ? T / pitchFactor : T;
    }
    for (let i = 0; i < outLen; i++) if (weight[i] > 0.15) out[i] /= weight[i];
    return out;
  }

  /** Resample: read the signal `factor` times faster (linear interpolation). */
  function resample(x, factor) {
    const n = Math.floor(x.length / factor);
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * factor;
      const j = Math.floor(p);
      const frac = p - j;
      const a = x[j] || 0, b = x[j + 1] || 0;
      y[i] = a + (b - a) * frac;
    }
    return y;
  }

  /** Gentle low-pass before speeding up, so resampling doesn't alias. */
  function lowpass(x, sr, cutoff) {
    const rc = 1 / (2 * Math.PI * cutoff);
    const a = (1 / sr) / (rc + 1 / sr);
    const y = new Float32Array(x.length);
    let prev = 0;
    for (let pass = 0; pass < 2; pass++) {
      const src = pass === 0 ? x : y.slice();
      prev = 0;
      for (let i = 0; i < x.length; i++) { prev += a * (src[i] - prev); y[i] = prev; }
    }
    return y;
  }

  function normalize(x, target) {
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    if (peak < 1e-6) return x;
    const g = target / peak;
    for (let i = 0; i < x.length; i++) x[i] *= g;
    return x;
  }

  /**
   * Main entry. semitones: pitch shift; formant: formant multiplier (1 = none).
   * Returns a new Float32Array of the same length.
   */
  function changeVoice(x, sr, semitones, formant) {
    const p = Math.pow(2, semitones / 12);
    const f = formant;
    let y = psola(x, sr, p / f, f);
    if (f > 1.001) y = lowpass(y, sr, (sr / 2) / f * 0.9);
    if (Math.abs(f - 1) > 0.001) y = resample(y, f);
    // Pad or trim to the exact original length.
    const out = new Float32Array(x.length);
    out.set(y.subarray(0, Math.min(y.length, x.length)));
    return normalize(out, 0.9);
  }

  global.VoiceDSP = { changeVoice, trackPitch, psola, resample };
})(typeof window !== "undefined" ? window : globalThis);
