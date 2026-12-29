import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getTTSProvider } from "@/lib/providers";
import { rateLimit } from "@/lib/rate-limit";
import { studentQuestionPrompt } from "@/lib/student-practice";

type Entry = { role: "assistant" | "user"; content: string };

// Never emit an incomplete or completed thinking block to the student.
function visibleText(raw: string): string {
  return raw
    .replace(/<(think|thinking|reasoning|thought)>[\s\S]*?<\/(think|thinking|reasoning|thought)>/gi, "")
    .replace(/<(think|thinking|reasoning|thought)>[\s\S]*/gi, "")
    .replace(/<\/(think|thinking|reasoning|thought)>/gi, "")
    .replace(/<[^>]*$/, "");
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (user?.role !== "student" || !user.id) return NextResponse.json({ error: "Student sign-in required" }, { status: 401 });
  if (!rateLimit(`student-practice:${user.id}`, 20, 60000)) return NextResponse.json({ error: "Too many requests. Please wait and try again." }, { status: 429 });

  try {
    const { id, answer, voice } = await req.json();
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || typeof answer !== "string" || !answer.trim() || answer.length > 4000) {
      return NextResponse.json({ error: "Enter an answer of up to 4,000 characters" }, { status: 400 });
    }
    const result = await pool.query("SELECT job_title, job_description, transcript, report, revision FROM student_practice_interviews WHERE id = $1 AND user_id = $2", [id, user.id]);
    if (!result.rows.length) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    const row = result.rows[0];
    if (row.report) return NextResponse.json({ error: "This practice interview is already complete" }, { status: 409 });
    const transcript = row.transcript as Entry[];
    if (!Array.isArray(transcript) || transcript.length >= 40) return NextResponse.json({ error: "This interview has reached its answer limit" }, { status: 400 });
    const next: Entry[] = [...transcript, { role: "user", content: answer.trim() }];
    const messages = [
      { role: "system", content: studentQuestionPrompt },
      { role: "user", content: `Job title: ${row.job_title}\nJob description:\n${row.job_description}` },
      ...next,
    ];
    const abort = new AbortController();
    const abortOnDisconnect = () => abort.abort();
    req.signal.addEventListener("abort", abortOnDisconnect, { once: true });
    const encoder = new TextEncoder();
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (data: unknown) => {
          if (!closed) {
            try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)); } catch { closed = true; }
          }
        };
        const audioTasks: Promise<void>[] = [];
        let audioIndex = 0;
        let audioBuffer = "";
        let visible = "";
        let raw = "";
        let eventBuffer = "";
        const started = Date.now();
        let firstTextMs: number | null = null;
        let firstAudioMs: number | null = null;
        const timeout = setTimeout(() => abort.abort(), 120000);

        const speak = (sentence: string) => {
          if (!voice || !sentence.trim()) return;
          const index = audioIndex++;
          const text = sentence.replace(/[^\x20-\x7E\u00C0-\u024F]/g, " ").replace(/\s+/g, " ").trim();
          if (!text) { send({ type: "audio_skip", index }); return; }
          const task = Promise.resolve().then(() => getTTSProvider().synthesize(text)).then((audio) => {
            if (index === 0) firstAudioMs = Date.now() - started;
            send({ type: "audio", index, audio: audio.toString("base64"), contentType: getTTSProvider().contentType });
          }).catch(() => send({ type: "audio_skip", index }));
          audioTasks.push(task);
        };
        const handleEvent = (event: string) => {
          const payload = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!payload || payload === "[DONE]") return;
          let json: any;
          try { json = JSON.parse(payload); } catch { throw new Error("Invalid model stream"); }
          const token = json.choices?.[0]?.delta?.content;
          if (typeof token !== "string" || !token) return;
          raw += token;
          const nextVisible = visibleText(raw);
          if (!nextVisible.startsWith(visible)) throw new Error("Model stream changed previously emitted text");
          const delta = nextVisible.slice(visible.length);
          visible = nextVisible;
          if (delta) {
            if (firstTextMs === null) firstTextMs = Date.now() - started;
            send({ type: "delta", text: delta }); audioBuffer += delta;
          }
          let boundary: RegExpExecArray | null;
          while ((boundary = /[.!?](?=\s)/.exec(audioBuffer))) {
            const end = boundary.index + 1;
            speak(audioBuffer.slice(0, end));
            audioBuffer = audioBuffer.slice(end);
          }
        };

        try {
          const response = await fetch(`${process.env.AI_BASE_URL}/v1/chat/completions`, {
            method: "POST",
            headers: { Authorization: `Bearer ${process.env.AI_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model: process.env.STUDENT_AI_MODEL || process.env.AI_MODEL || "gpt-4o", messages, max_tokens: 120, temperature: 0.4, stream: true }),
            signal: abort.signal,
          });
          if (!response.ok || !response.body) throw new Error(`Model returned HTTP ${response.status}`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            eventBuffer += decoder.decode(part.value, { stream: true });
            const events = eventBuffer.split(/\r?\n\r?\n/);
            eventBuffer = events.pop() || "";
            for (const event of events) handleEvent(event);
          }
          eventBuffer += decoder.decode();
          if (eventBuffer.trim()) handleEvent(eventBuffer);
          const reply = visible.trim();
          if (!reply) throw new Error("Model returned an empty response");
          speak(audioBuffer);
          if (abort.signal.aborted || closed) throw new Error("Request disconnected before saving");
          next.push({ role: "assistant", content: reply });
          const saved = await pool.query("UPDATE student_practice_interviews SET transcript = $1, revision = revision + 1 WHERE id = $2 AND user_id = $3 AND revision = $4 AND report IS NULL RETURNING id", [JSON.stringify(next), id, user.id, row.revision]);
          if (!saved.rowCount) throw new Error("Interview changed during generation");
          await Promise.all(audioTasks);
          send({ type: "done", transcript: next });
          console.log(`[StudentPractice] first text=${firstTextMs ?? "none"}ms, first voice=${firstAudioMs ?? "none"}ms, total=${Date.now() - started}ms`);
        } catch (error) {
          console.error("Student practice stream failed:", (error as Error).message);
          send({ type: "error", error: "Unable to complete the response. Your answer has not been saved; please retry." });
        } finally {
          clearTimeout(timeout);
          req.signal.removeEventListener("abort", abortOnDisconnect);
          if (!closed) { try { controller.close(); } catch {} closed = true; }
        }
      },
      cancel() { closed = true; abort.abort(); },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
  } catch (error) {
    console.error("Student practice stream setup failed:", (error as Error).message);
    return NextResponse.json({ error: "Unable to start the response" }, { status: 500 });
  }
}
