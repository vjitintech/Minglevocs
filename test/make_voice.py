# Generates a speech-like test signal (harmonic voice with syllable rhythm).
import math, struct, wave, sys
sr = 48000; dur = 12
w = wave.open(sys.argv[1], 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
frames = bytearray()
for n in range(sr * dur):
    t = n / sr
    f0 = 150 + 25 * math.sin(2 * math.pi * 0.7 * t)
    ph = 2 * math.pi * (150 * t - 25 / (2 * math.pi * 0.7) * math.cos(2 * math.pi * 0.7 * t))
    v = sum(math.sin(k * ph) / k for k in range(1, 12))
    env = 0.35 + 0.65 * abs(math.sin(2 * math.pi * 3.5 * t))
    frames += struct.pack('<h', int(max(-1, min(1, 0.25 * v * env)) * 32767))
w.writeframes(bytes(frames)); w.close()
