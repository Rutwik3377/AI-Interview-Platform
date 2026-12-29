import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { pool } from "@/lib/db";
import { getTTSProvider } from "@/lib/providers";
import { stripThinking } from "@/lib/ai";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (user?.role !== "student" || !user.id) return NextResponse.json({ error: "Student sign-in required" }, { status: 401 });
  if (!rateLimit(`student-voice:${user.id}`, 30, 60000)) return NextResponse.json({ error: "Too many voice requests" }, { status: 429 });
  try {
    const { id, index } = await req.json();
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || !Number.isInteger(index) || index < 0 || index > 40) {
      return NextResponse.json({ error: "Invalid question" }, { status: 400 });
    }
    const { rows } = await pool.query("SELECT transcript FROM student_practice_interviews WHERE id = $1 AND user_id = $2", [id, user.id]);
    const entry = rows[0]?.transcript?.[index];
    if (!entry || entry.role !== "assistant" || typeof entry.content !== "string" || !entry.content.trim() || entry.content.length > 8000) {
      return NextResponse.json({ error: "Question not found" }, { status: 404 });
    }
    const text = stripThinking(entry.content).replace(/[^\x20-\x7E\u00C0-\u024F]/g, " ").replace(/\s{2,}/g, " ").trim();
    const provider = getTTSProvider();
    const audio = await provider.synthesize(text);
    return NextResponse.json({ audio: audio.toString("base64"), contentType: provider.contentType });
  } catch (error) {
    console.error("Student interviewer voice failed:", error);
    return NextResponse.json({ error: "Unable to play the interviewer voice" }, { status: 500 });
  }
}
