"use client";

import { useCallback, useEffect, useState } from "react";
import { signOut, useSession } from "next-auth/react";
import { StudentVoiceInterview } from "@/components/StudentVoiceInterview";

type Entry = { role: "assistant" | "user"; content: string };
type AudioEvent = { type: "audio" | "audio_skip"; index: number; audio?: string; contentType?: string };
type Report = { score: number; summary: string; strengths: string[]; improvements: string[]; nextSteps: string[] };
type Practice = { id: string; job_title: string; created_at: string; completed_at: string | null; transcript?: Entry[]; report?: Report | null };

export default function StudentPracticePage() {
  const { data: session, status } = useSession();
  const [items, setItems] = useState<Practice[]>([]);
  const [current, setCurrent] = useState<Practice | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingAnswer, setPendingAnswer] = useState("");
  const [streamedReply, setStreamedReply] = useState("");

  const loadList = useCallback(async () => {
    const res = await fetch("/api/student/practice");
    if (!res.ok) throw new Error("Unable to load your practice interviews.");
    setItems(await res.json());
  }, []);

  const openPractice = useCallback(async (id: string) => {
    const res = await fetch(`/api/student/practice?id=${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error("Unable to open this practice interview.");
    setCurrent(await res.json());
  }, []);

  useEffect(() => {
    if (status === "authenticated" && (session?.user as any)?.role === "student") {
      loadList().catch((err) => setError(err.message));
    }
  }, [status, session, loadList]);

  async function createPractice(e: React.FormEvent) {
    e.preventDefault(); setError(""); setBusy(true);
    try {
      const form = new FormData();
      form.set("title", title); form.set("description", description);
      if (file) form.set("file", file);
      const res = await fetch("/api/student/practice", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Unable to start practice.");
      await openPractice(data.id); await loadList();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  async function sendAction(action: "answer" | "finish", spokenAnswer?: string, onAudio?: (event: AudioEvent) => void): Promise<Entry[] | null> {
    if (!current) return null;
    const answerToSend = spokenAnswer ?? answer;
    if (spokenAnswer) setAnswer(spokenAnswer);
    setError(""); setBusy(true);
    try {
      if (action === "answer") {
        setPendingAnswer(answerToSend.trim()); setStreamedReply("");
        const res = await fetch("/api/student/practice/stream", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: current.id, answer: answerToSend, voice: !!onAudio }) });
        if (!res.ok || !res.body) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || "Unable to start the response.");
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let completed: Entry[] | null = null;
        const handleEvent = (event: string) => {
          const payload = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!payload) return;
          const data = JSON.parse(payload);
          if (data.type === "delta" && typeof data.text === "string") setStreamedReply((previous) => previous + data.text);
          else if ((data.type === "audio" || data.type === "audio_skip") && onAudio) onAudio(data);
          else if (data.type === "error") throw new Error(data.error || "Unable to complete the response.");
          else if (data.type === "done" && Array.isArray(data.transcript)) completed = data.transcript;
        };
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const events = buffer.split(/\r?\n\r?\n/);
          buffer = events.pop() || "";
          for (const event of events) handleEvent(event);
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleEvent(buffer);
        if (!completed) throw new Error("The response was interrupted. Please reopen the interview to check whether the answer was saved.");
        setCurrent({ ...current, transcript: completed }); setAnswer("");
        return completed;
      }
      const res = await fetch("/api/student/practice", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: current.id, action, answer: answerToSend }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Unable to continue practice.");
      setCurrent({ ...current, report: data.report, completed_at: new Date().toISOString() }); await loadList(); return null;
    } catch (err) {
      if (action === "answer") {
        try {
          const latestResponse = await fetch(`/api/student/practice?id=${encodeURIComponent(current.id)}`);
          if (!latestResponse.ok) throw new Error("Unable to check the interview");
          const latest: Practice = await latestResponse.json();
          const before = current.transcript || [];
          const after = latest.transcript || [];
          const samePrefix = before.every((entry, index) => entry.role === after[index]?.role && entry.content === after[index]?.content);
          const saved = samePrefix && after.length === before.length + 2 && after[before.length]?.role === "user" && after[before.length]?.content === answerToSend.trim() && after[before.length + 1]?.role === "assistant";
          if (saved) { setCurrent(latest); setAnswer(""); setError("The response was saved, but the connection was interrupted."); return after; }
          if (!samePrefix || after.length !== before.length) { setCurrent(latest); setError("The interview changed in another session. Review it before sending again."); }
          else setError((err as Error).message);
        } catch { setError("Could not confirm whether your answer was saved. Reopen this interview before retrying."); }
      } else setError((err as Error).message);
    }
    finally { setBusy(false); setPendingAnswer(""); setStreamedReply(""); }
    return null;
  }

  if (status === "loading") return <main className="p-8">Loading...</main>;
  if (!session?.user || (session.user as any).role !== "student") return <main className="p-8">Sign in with a student account to use practice interviews.</main>;

  if (current && !current.report) {
    return <StudentVoiceInterview
      key={current.id}
      interviewId={current.id}
      title={current.job_title}
      studentName={session.user.name || "Student"}
      transcript={current.transcript || []}
      pendingAnswer={pendingAnswer}
      streamedReply={streamedReply}
      answer={answer}
      error={error}
      busy={busy}
      onAnswer={(text, onAudio) => sendAction("answer", text, onAudio)}
      onAnswerChange={setAnswer}
      onTypedAnswer={(text) => { void sendAction("answer", text); }}
      onFinish={() => { void sendAction("finish"); }}
      onLeave={() => { setCurrent(null); setAnswer(""); setError(""); }}
    />;
  }

  return (
    <main className="student-practice-page min-h-screen bg-gray-50 px-4 py-8 sm:px-8">
      <div className="mx-auto max-w-5xl space-y-6">
        <header className="student-print-hidden flex flex-wrap items-center justify-between gap-4">
          <div><p className="text-sm font-semibold text-indigo-600">InterviewAI</p><h1 className="text-3xl font-bold">Student practice</h1><p className="text-gray-600">Practise for a role and get feedback you can act on.</p></div>
          <button className="btn-secondary" onClick={() => signOut({ callbackUrl: "/login" })}>Sign out</button>
        </header>
        {error && <div role="alert" className="student-print-hidden rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</div>}
        <div className="student-practice-layout grid gap-6 lg:grid-cols-[260px_1fr]">
          <aside className="student-print-hidden card h-fit p-4">
            <button className="btn-primary w-full" onClick={() => { setCurrent(null); setError(""); }} disabled={busy}>New practice</button>
            <h2 className="mt-6 mb-3 font-semibold">Your practice history</h2>
            {!items.length && <p className="text-sm text-gray-500">No practice interviews yet.</p>}
            <div className="space-y-2">{items.map((item) => <button key={item.id} disabled={busy} onClick={() => { setError(""); openPractice(item.id).catch((err) => setError(err.message)); }} className="w-full rounded-lg border p-3 text-left text-sm hover:bg-indigo-50"><span className="block font-medium">{item.job_title}</span><span className="text-xs text-gray-500">{item.completed_at ? "Feedback ready" : "In progress"}</span></button>)}</div>
          </aside>
          <section className="student-report-container card p-5 sm:p-7">
            {!current ? <form onSubmit={createPractice} className="space-y-5">
              <div><h2 className="text-xl font-bold">Start a practice interview</h2><p className="mt-1 text-sm text-gray-600">Paste a job description or upload a PDF, DOCX, or TXT file. Your uploaded file takes precedence over pasted text.</p></div>
              <div><label htmlFor="job-title" className="label">Job title</label><input id="job-title" className="input-field" required maxLength={255} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="For example, Junior Software Engineer" /></div>
              <div><label htmlFor="job-description" className="label">Job description</label><textarea id="job-description" className="input-field min-h-40" maxLength={15000} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Paste the job description here" /></div>
              <div><label htmlFor="job-file" className="label">Or upload a job description</label><input id="job-file" type="file" accept=".pdf,.docx,.txt" onChange={(e) => setFile(e.target.files?.[0] || null)} className="block w-full text-sm" /><p className="mt-1 text-xs text-gray-500">Maximum file size: 2 MB.</p></div>
              <p className="text-sm text-gray-500">You can practise by voice or text. Screen sharing and proctoring are not required.</p>
              <button className="btn-primary" disabled={busy || !title.trim() || (!file && description.trim().length < 20)}>{busy ? "Starting practice..." : "Start practice"}</button>
            </form> : <div className="space-y-5">
              <div className="student-print-hidden"><h2 className="text-xl font-bold">{current.job_title}</h2><p className="text-sm text-gray-500">Your private practice interview</p></div>
              <div className="student-print-hidden max-h-[32rem] space-y-3 overflow-y-auto rounded-xl bg-gray-50 p-4" aria-live="polite">
                {current.transcript?.map((entry, i) => <div key={i} className={`rounded-lg p-3 text-sm whitespace-pre-wrap ${entry.role === "user" ? "ml-8 bg-indigo-100" : "mr-8 bg-white border"}`}><span className="mb-1 block text-xs font-semibold text-gray-500">{entry.role === "user" ? "You" : "AI interviewer"}</span>{entry.content}</div>)}
              </div>
              {current.report && <div className="student-practice-report space-y-4 rounded-xl border border-indigo-100 bg-indigo-50 p-5">
                <div className="student-print-hidden flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-gray-600">Choose Save as PDF in the print dialog.</p><button type="button" className="btn-primary" onClick={() => window.print()}>Save report as PDF</button></div>
                <header className="student-report-section border-b border-indigo-200 pb-4"><p className="text-xs font-semibold uppercase tracking-wide text-indigo-700">InterviewAI - Student practice</p><h1 className="mt-1 text-xl font-bold text-gray-900">Interview practice report</h1><p className="mt-1 text-sm text-gray-700">{current.job_title} | {session.user.name || "Student"}</p><p className="text-xs text-gray-500">{current.completed_at ? `Completed ${new Date(current.completed_at).toLocaleDateString()}` : "Completed practice"}</p></header>
                <div className="student-report-section"><h2 className="font-bold text-lg text-gray-900">Practice score: {current.report.score}/5</h2><p className="text-sm text-gray-600">AI feedback is guidance and may contain mistakes.</p></div>
                <div className="student-report-section"><h2 className="font-semibold text-gray-900">Summary</h2><p className="mt-1 whitespace-pre-wrap text-sm text-gray-800">{current.report.summary}</p></div>
                {([["Strengths", current.report.strengths], ["Areas to improve", current.report.improvements], ["Suggested next steps", current.report.nextSteps]] as [string, string[]][]).map(([heading, values]) => <div className="student-report-section" key={heading}><h2 className="font-semibold text-gray-900">{heading}</h2><ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-gray-800">{values.map((value, i) => <li key={i}>{value}</li>)}</ul></div>)}
                <div className="hidden print:block"><h2 className="mb-3 border-b border-gray-300 pb-2 font-semibold text-gray-900">Interview transcript</h2><div className="space-y-3">{current.transcript?.map((entry, i) => <div key={i} className="student-report-section text-sm text-gray-800"><p className="font-semibold">{entry.role === "user" ? "Student" : "AI interviewer"}</p><p className="whitespace-pre-wrap">{entry.content}</p></div>)}</div></div>
              </div>}
            </div>}
          </section>
        </div>
      </div>
    </main>
  );
}
