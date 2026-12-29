"use client";

import { useEffect, useRef, useState } from "react";
import { useSTT } from "@/hooks/useSTT";

type Entry = { role: "assistant" | "user"; content: string };
type AudioEvent = { type: "audio" | "audio_skip"; index: number; audio?: string; contentType?: string };
type AudioQueue = { chunks: Map<number, AudioEvent>; next: number; ended: boolean; wake: (() => void) | null };
type Props = {
  interviewId: string;
  title: string;
  studentName: string;
  transcript: Entry[];
  pendingAnswer: string;
  streamedReply: string;
  answer: string;
  error: string;
  busy: boolean;
  onAnswer: (text: string, onAudio: (event: AudioEvent) => void) => Promise<Entry[] | null>;
  onAnswerChange: (text: string) => void;
  onTypedAnswer: (text: string) => void;
  onFinish: () => void;
  onLeave: () => void;
};

export function StudentVoiceInterview({ interviewId, title, studentName, transcript, pendingAnswer, streamedReply, answer, error, busy, onAnswer, onAnswerChange, onTypedAnswer, onFinish, onLeave }: Props) {
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraLoading, setCameraLoading] = useState(false);
  const [pauseSeconds, setPauseSeconds] = useState(5);
  const [phase, setPhase] = useState<"idle" | "speaking" | "listening" | "thinking">("idle");
  const [interim, setInterim] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const [confirmFinish, setConfirmFinish] = useState(false);
  const activeRef = useRef(false);
  const mountedRef = useRef(true);
  const startingRef = useRef(false);
  const cameraLoadingRef = useRef(false);
  const sessionRef = useRef(0);
  const audioGenerationRef = useRef(0);
  const speakingRef = useRef(false);
  const workingRef = useRef(false);
  const endingRef = useRef(false);
  const micRef = useRef<MediaStream | null>(null);
  const cameraRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fetchRef = useRef<AbortController | null>(null);
  const audioRef = useRef<{ audio: HTMLAudioElement; url: string; resolve: () => void } | null>(null);
  const queueRef = useRef<AudioQueue | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const submitRef = useRef<(text: string) => void>(() => {});

  const stt = useSTT({
    providers: ["browser"], interviewId, token: "", isAISpeaking: speakingRef,
    isStarted: active, isEnding: endingRef, mediaStream: micRef, silenceDelayMs: pauseSeconds * 1000,
    includeInterimOnSilence: true, showBufferedText: true,
    onInterim: setInterim, onComplete: (text) => submitRef.current(text),
    onError: () => {
      if (activeRef.current) {
        stopVoice();
        setVoiceError("Speech recognition could not start. Check Chrome's microphone permission and connection, or type your answer below.");
      }
    },
  });

  function stopAudio() {
    audioGenerationRef.current++;
    fetchRef.current?.abort();
    fetchRef.current = null;
    const currentAudio = audioRef.current;
    if (currentAudio) {
      currentAudio.audio.onended = null;
      currentAudio.audio.onerror = null;
      currentAudio.audio.pause();
      URL.revokeObjectURL(currentAudio.url);
      audioRef.current = null;
      currentAudio.resolve();
    }
    speakingRef.current = false;
    queueRef.current?.wake?.();
  }

  async function playStreamAudio(event: AudioEvent, session: number) {
    if (event.type === "audio_skip" || !event.audio) {
      if (activeRef.current && session === sessionRef.current) setVoiceError("Some interviewer audio was unavailable. You can read the question or replay it.");
      return;
    }
    const bytes = Uint8Array.from(atob(event.audio), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: event.contentType || "audio/mpeg" }));
    const audio = new Audio(url);
    speakingRef.current = true; setPhase("speaking");
    try {
      await new Promise<void>((resolve, reject) => {
        audioRef.current = { audio, url, resolve };
        audio.onended = () => resolve();
        audio.onerror = () => reject(new Error("Audio playback failed"));
        audio.play().catch(reject);
      });
    } catch {
      if (activeRef.current && session === sessionRef.current) setVoiceError("The interviewer voice could not play. You can read the question or replay it.");
    } finally {
      if (audioRef.current?.audio === audio) { URL.revokeObjectURL(url); audioRef.current = null; }
      if (session === sessionRef.current) speakingRef.current = false;
    }
  }

  async function drainAudioQueue(queue: AudioQueue, session: number) {
    while (activeRef.current && session === sessionRef.current) {
      const event = queue.chunks.get(queue.next);
      if (event) {
        queue.chunks.delete(queue.next++);
        await playStreamAudio(event, session);
      } else if (queue.ended) break;
      else {
        setPhase("thinking");
        await new Promise<void>((resolve) => { queue.wake = resolve; });
        queue.wake = null;
      }
    }
  }

  async function speakQuestion(index: number) {
    if (!activeRef.current) return;
    stopAudio();
    const generation = audioGenerationRef.current;
    speakingRef.current = true;
    setPhase("speaking");
    const controller = new AbortController();
    fetchRef.current = controller;
    try {
      const res = await fetch("/api/student/practice/voice", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: interviewId, index }), signal: controller.signal,
      });
      if (!res.ok) throw new Error("Voice unavailable");
      const data = await res.json();
      if (!activeRef.current || generation !== audioGenerationRef.current) return;
      if (typeof data.audio !== "string") throw new Error("Voice unavailable");
      const bytes = Uint8Array.from(atob(data.audio), (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: data.contentType || "audio/mpeg" }));
      const audio = new Audio(url);
      await new Promise<void>((resolve, reject) => {
        audioRef.current = { audio, url, resolve };
        audio.onended = () => resolve();
        audio.onerror = () => reject(new Error("Audio playback failed"));
        audio.play().catch(reject);
      });
    } catch (err) {
      if ((err as Error).name !== "AbortError" && activeRef.current && generation === audioGenerationRef.current) {
        setVoiceError("The interviewer voice could not play. Check your speaker and voice-provider settings, then use Replay question. You can still read the transcript.");
      }
    } finally {
      if (fetchRef.current === controller) fetchRef.current = null;
      if (generation === audioGenerationRef.current) {
        const currentAudio = audioRef.current;
        if (currentAudio) { URL.revokeObjectURL(currentAudio.url); audioRef.current = null; }
        speakingRef.current = false;
      }
    }
  }

  function stopVoice(preserveUnsent = true) {
    const unsent = stt.getBuffered();
    if (preserveUnsent && unsent) onAnswerChange(answer.trim() ? `${answer.trim()}\n${unsent}` : unsent);
    sessionRef.current++;
    activeRef.current = false;
    endingRef.current = true;
    stt.stop();
    stopAudio();
    micRef.current?.getTracks().forEach((track) => track.stop());
    micRef.current = null;
    setInterim(""); setPhase("idle"); setActive(false);
  }

  async function startVoice() {
    if (startingRef.current) return;
    setVoiceError("");
    if (!(window as any).SpeechRecognition && !(window as any).webkitSpeechRecognition) {
      setVoiceError("Voice recognition is unavailable in this browser. Use Chrome or continue by typing."); return;
    }
    const session = ++sessionRef.current;
    startingRef.current = true; setStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current || session !== sessionRef.current) { stream.getTracks().forEach((track) => track.stop()); return; }
      micRef.current = stream;
      activeRef.current = true; endingRef.current = false; setActive(true);
      const lastQuestion = transcript.map((entry) => entry.role).lastIndexOf("assistant");
      if (lastQuestion >= 0) await speakQuestion(lastQuestion);
      if (activeRef.current && session === sessionRef.current) { setPhase("listening"); stt.start(); }
    } catch {
      if (mountedRef.current && session === sessionRef.current) setVoiceError("Microphone access was not granted. Allow it in your browser settings and try again.");
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setStarting(false);
    }
  }

  submitRef.current = (text) => {
    if (!activeRef.current || workingRef.current || !text.trim()) return;
    workingRef.current = true;
    const session = sessionRef.current;
    stt.stop(); setInterim(""); setPhase("thinking");
    void (async () => {
      const queue: AudioQueue = { chunks: new Map(), next: 0, ended: false, wake: null };
      queueRef.current = queue;
      const playback = drainAudioQueue(queue, session);
      try {
        const next = await onAnswer(text.trim(), (event) => {
          if (!activeRef.current || session !== sessionRef.current || !Number.isInteger(event.index) || event.index < 0) return;
          queue.chunks.set(event.index, event);
          queue.wake?.();
        });
        queue.ended = true; queue.wake?.();
        await playback;
        if (!activeRef.current || session !== sessionRef.current) return;
        if (!next) { stopVoice(); setVoiceError("Your answer could not be sent. It is available below so you can retry."); return; }
      } finally {
        queue.ended = true; queue.wake?.();
        if (queueRef.current === queue) queueRef.current = null;
        workingRef.current = false;
        if (activeRef.current && session === sessionRef.current) { setPhase("listening"); stt.start(); }
      }
    })();
  };

  async function replayQuestion() {
    if (!activeRef.current || workingRef.current) return;
    const session = sessionRef.current;
    workingRef.current = true; stt.stop(); setVoiceError("");
    try {
      const index = transcript.map((entry) => entry.role).lastIndexOf("assistant");
      if (index >= 0) await speakQuestion(index);
    } finally {
      workingRef.current = false;
      if (activeRef.current && session === sessionRef.current) { setPhase("listening"); stt.start(); }
    }
  }

  async function toggleCamera() {
    if (cameraLoadingRef.current) return;
    if (cameraRef.current) {
      cameraRef.current.getTracks().forEach((track) => track.stop()); cameraRef.current = null; setCameraOn(false); return;
    }
    cameraLoadingRef.current = true; setCameraLoading(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      if (!mountedRef.current) { stream.getTracks().forEach((track) => track.stop()); return; }
      cameraRef.current = stream; setCameraOn(true);
      if (videoRef.current) videoRef.current.srcObject = stream;
    } catch { if (mountedRef.current) setVoiceError("Camera access was not granted. You can continue without video."); }
    finally { cameraLoadingRef.current = false; if (mountedRef.current) setCameraLoading(false); }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionRef.current++;
      audioGenerationRef.current++;
      activeRef.current = false;
      endingRef.current = true;
      fetchRef.current?.abort();
      queueRef.current?.wake?.();
      const audio = audioRef.current;
      if (audio) { audio.audio.pause(); URL.revokeObjectURL(audio.url); audio.resolve(); audioRef.current = null; }
      micRef.current?.getTracks().forEach((track) => track.stop());
      cameraRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [transcript, pendingAnswer, streamedReply, interim]);

  function leaveRoom() {
    if (activeRef.current) stopVoice();
    cameraRef.current?.getTracks().forEach((track) => track.stop());
    cameraRef.current = null;
    onLeave();
  }

  function finishPractice() {
    setConfirmFinish(false);
    if (activeRef.current) stopVoice(false);
    cameraRef.current?.getTracks().forEach((track) => track.stop());
    cameraRef.current = null;
    setCameraOn(false);
    onFinish();
  }

  function submitTypedAnswer() {
    if (!answer.trim() || busy) return;
    const unsent = activeRef.current ? stt.getBuffered() : "";
    const combined = [answer.trim(), unsent].filter(Boolean).join("\n");
    if (activeRef.current) stopVoice(false);
    onTypedAnswer(combined);
  }

  return (
    <div className="interview-room flex h-[100dvh] min-h-[500px] flex-col overflow-hidden">
      <header className="glass flex items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="min-w-0"><h1 className="truncate text-sm font-semibold text-zinc-100">{title}</h1><p className="text-xs text-zinc-500">Student practice interview</p></div>
        <div className="flex items-center gap-4">
          <span className="hidden text-xs text-zinc-400 sm:inline">{phase === "thinking" ? "AI is thinking..." : phase === "speaking" ? "AI is speaking..." : phase === "listening" ? (stt.connected ? "Listening" : "Connecting microphone...") : "Microphone off"}</span>
          <button type="button" className="text-xs text-zinc-400 hover:text-white disabled:opacity-40" disabled={busy} onClick={leaveRoom}>Back to practice</button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 lg:flex-row lg:overflow-hidden">
        <div className="relative min-h-[220px] flex-[5] overflow-hidden rounded-2xl border border-white/5 bg-zinc-900 lg:min-h-0">
          <video ref={videoRef} autoPlay muted playsInline className={`absolute inset-0 h-full w-full -scale-x-100 object-cover ${cameraOn ? "" : "hidden"}`} />
          {!cameraOn && <div className="absolute inset-0 flex items-center justify-center"><div className="flex h-24 w-24 items-center justify-center rounded-full bg-zinc-800 text-3xl font-semibold text-zinc-400">{studentName.charAt(0).toUpperCase() || "S"}</div></div>}
          <div className="absolute bottom-4 left-4 rounded-lg bg-black/60 px-3 py-1.5 text-sm text-white">{studentName || "Student"}</div>
          <div className="absolute right-4 top-4 flex items-center gap-3">
            <div className={`relative h-14 w-14 rounded-full bg-gradient-to-b from-amber-200 to-amber-300 ${phase === "speaking" ? "shadow-lg shadow-blue-500/50" : ""}`}>
              <div className="absolute left-1 right-1 top-0 h-6 rounded-t-full bg-gray-800" />
              <div className="absolute left-3 top-6 h-2 w-2 rounded-full bg-gray-800" />
              <div className="absolute right-3 top-6 h-2 w-2 rounded-full bg-gray-800" />
              <div className="absolute bottom-3 left-1/2 h-1 w-2 -translate-x-1/2 rounded-full bg-gray-700" />
            </div>
            <span className="rounded-lg bg-black/60 px-3 py-2 text-xs font-medium text-zinc-200">Alex (AI)</span>
          </div>
        </div>

        <div className="glass flex min-h-[320px] flex-[3] flex-col overflow-hidden rounded-2xl lg:min-h-0">
          <div className="border-b border-white/5 px-4 py-3 text-xs text-emerald-400">Practice mode · no screen sharing or proctoring</div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4" aria-live="polite">
            <h2 className="mb-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">Live transcript</h2>
            <div className="space-y-4">
              {transcript.map((entry, index) => <TranscriptMessage key={index} role={entry.role} text={entry.content} />)}
              {pendingAnswer && <TranscriptMessage role="user" text={pendingAnswer} />}
              {streamedReply && <TranscriptMessage role="assistant" text={streamedReply} />}
              {interim && <div className="ml-auto max-w-[85%] rounded-2xl bg-zinc-700/30 px-4 py-2 text-sm italic text-zinc-400">{interim}...</div>}
              {busy && !streamedReply && <p className="text-sm text-blue-300">{pendingAnswer ? "AI is thinking..." : "Preparing your feedback..."}</p>}
              <div ref={transcriptEndRef} />
            </div>
          </div>
          {(error || voiceError) && <div role="alert" className="border-t border-red-500/20 bg-red-950/30 px-4 py-3 text-xs text-red-200">{error || voiceError}</div>}
          <div className="border-t border-white/5 p-3">
            <div className="flex items-center gap-2">
              <label htmlFor="practice-answer" className="sr-only">Your answer</label>
              <input id="practice-answer" value={answer} maxLength={4000} onChange={(event) => onAnswerChange(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); submitTypedAnswer(); } }} disabled={busy} placeholder={busy ? "AI is thinking..." : "Type a message or use voice..."} className="min-w-0 flex-1 rounded-lg border border-white/5 bg-zinc-800/60 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none disabled:opacity-50" />
              <button type="button" onClick={submitTypedAnswer} disabled={busy || !answer.trim()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm text-white disabled:opacity-40" aria-label="Send answer">➜</button>
            </div>
            <p className="mt-2 text-[11px] text-zinc-500">Your answer sends after {pauseSeconds} seconds of silence, or choose Done speaking. Chrome speech recognition may process audio through its provider.</p>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2 px-3 pb-4 pt-1 sm:gap-3">
        {!active ? <button type="button" className="rounded-full bg-zinc-700 px-4 py-3 text-sm text-white hover:bg-zinc-600 disabled:opacity-40" disabled={busy || starting} onClick={startVoice}>{starting ? "Starting microphone..." : "Start microphone"}</button> : <button type="button" className="rounded-full bg-zinc-700 px-4 py-3 text-sm text-white hover:bg-zinc-600" onClick={stopVoice}>Mute microphone</button>}
        <button type="button" className="rounded-full bg-blue-600 px-4 py-3 text-sm text-white hover:bg-blue-500 disabled:opacity-40" disabled={!active || busy || phase !== "listening"} onClick={() => { if (!stt.submitCurrent()) setVoiceError("No speech detected yet. Speak your answer first, or type it in the transcript."); }}>Done speaking</button>
        <button type="button" className={`rounded-full px-4 py-3 text-sm text-white disabled:opacity-40 ${cameraOn ? "bg-zinc-700 hover:bg-zinc-600" : "bg-red-600 hover:bg-red-500"}`} disabled={cameraLoading} onClick={toggleCamera}>{cameraLoading ? "Starting camera..." : cameraOn ? "Stop video" : "Start video"}</button>
        <button type="button" className="rounded-full bg-zinc-700 px-4 py-3 text-sm text-white hover:bg-zinc-600 disabled:opacity-40" disabled={!active || busy || phase === "speaking" || phase === "thinking"} onClick={replayQuestion}>Replay question</button>
        <label className="flex items-center gap-2 text-xs text-zinc-400">Thinking time <select aria-label="Thinking time before sending" value={pauseSeconds} onChange={(event) => setPauseSeconds(Number(event.target.value))} className="rounded-lg border border-white/10 bg-zinc-800 px-2 py-2 text-sm text-white"><option value={3}>3 seconds</option><option value={5}>5 seconds</option><option value={8}>8 seconds</option><option value={12}>12 seconds</option></select></label>
        <button type="button" className="glow-red rounded-full bg-red-600 px-6 py-3 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-40" disabled={busy || !transcript.some((entry) => entry.role === "user")} onClick={() => setConfirmFinish(true)}>End interview</button>
      </div>

      {confirmFinish && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" role="dialog" aria-modal="true" aria-labelledby="finish-practice-title"><div className="glass w-full max-w-sm rounded-2xl p-6"><h2 id="finish-practice-title" className="text-lg font-semibold text-white">Finish practice?</h2><p className="mt-2 text-sm text-zinc-400">The AI will prepare your feedback. Unsent typed or spoken answers will not be included.</p><div className="mt-6 flex justify-end gap-3"><button type="button" className="rounded-lg bg-zinc-700 px-4 py-2 text-sm text-white" onClick={() => setConfirmFinish(false)}>Continue</button><button type="button" className="rounded-lg bg-red-600 px-4 py-2 text-sm text-white" onClick={finishPractice}>Finish and get feedback</button></div></div></div>}
    </div>
  );
}

function TranscriptMessage({ role, text }: { role: "assistant" | "user"; text: string }) {
  return <div className={`flex gap-3 ${role === "user" ? "flex-row-reverse" : ""}`}><div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold ${role === "assistant" ? "bg-gradient-to-br from-blue-500 to-purple-600 text-white" : "bg-zinc-700 text-zinc-300"}`}>{role === "assistant" ? "A" : "Y"}</div><div className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${role === "assistant" ? "rounded-tl-sm bg-blue-600/20 text-blue-100" : "rounded-tr-sm bg-zinc-700/50 text-zinc-200"}`}>{text}</div></div>;
}
