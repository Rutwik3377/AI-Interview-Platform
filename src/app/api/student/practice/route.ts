import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { randomUUID } from "crypto";
import mammoth from "mammoth";
import { authOptions } from "@/lib/auth";
import { pool } from "@/lib/db";
import { callStudentPracticeAI } from "@/lib/ai";
import { parseScorecardJSON } from "@/lib/parse-scorecard";
import { rateLimit } from "@/lib/rate-limit";
import { studentQuestionPrompt } from "@/lib/student-practice";

type Entry = { role: "assistant" | "user"; content: string };

async function studentId(): Promise<string | null> {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  return user?.role === "student" && user.id ? user.id : null;
}

export async function GET(req: Request) {
  const userId = await studentId();
  if (!userId) return NextResponse.json({ error: "Student sign-in required" }, { status: 401 });
  try {
    const id = new URL(req.url).searchParams.get("id");
    if (id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return NextResponse.json({ error: "Invalid interview" }, { status: 400 });
    const result = id
      ? await pool.query("SELECT id, job_title, job_description, transcript, report, created_at, completed_at FROM student_practice_interviews WHERE id = $1 AND user_id = $2", [id, userId])
      : await pool.query("SELECT id, job_title, created_at, completed_at FROM student_practice_interviews WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100", [userId]);
    if (id && !result.rows.length) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    return NextResponse.json(id ? result.rows[0] : result.rows);
  } catch (error) {
    console.error("Student practice read failed:", error);
    return NextResponse.json({ error: "Unable to load practice interviews" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const userId = await studentId();
  if (!userId) return NextResponse.json({ error: "Student sign-in required" }, { status: 401 });
  if (!rateLimit(`student-practice:${userId}`, 20, 60000)) return NextResponse.json({ error: "Too many requests. Please wait and try again." }, { status: 429 });
  try {
    const type = req.headers.get("content-type") || "";
    if (type.includes("multipart/form-data")) {
      const form = await req.formData();
      const title = String(form.get("title") || "").trim();
      let description = String(form.get("description") || "").trim();
      const file = form.get("file");
      if (file instanceof File && file.size) {
        if (file.size > 2 * 1024 * 1024) return NextResponse.json({ error: "File must be 2 MB or smaller" }, { status: 400 });
        const data = Buffer.from(await file.arrayBuffer());
        const filename = file.name.toLowerCase();
        if (filename.endsWith(".txt")) description = data.toString("utf8").trim();
        else if (filename.endsWith(".docx")) description = (await mammoth.extractRawText({ buffer: data })).value.trim();
        else if (filename.endsWith(".pdf")) description = (await require("pdf-parse/lib/pdf-parse.js")(data)).text.trim();
        else return NextResponse.json({ error: "Upload a PDF, DOCX, or TXT file" }, { status: 400 });
      }
      if (!title || title.length > 255 || description.length < 20 || description.length > 15000) return NextResponse.json({ error: "Enter a job title and a job description between 20 and 15,000 characters" }, { status: 400 });
      const opening = await callStudentPracticeAI([{ role: "system", content: studentQuestionPrompt }, { role: "user", content: `Start a practice interview for ${title}. Job description:\n${description}` }]);
      if (!opening.trim()) throw new Error("AI returned an empty opening");
      const id = randomUUID();
      await pool.query("INSERT INTO student_practice_interviews (id, user_id, job_title, job_description, transcript) VALUES ($1, $2, $3, $4, $5)", [id, userId, title, description, JSON.stringify([{ role: "assistant", content: opening }])]);
      return NextResponse.json({ id }, { status: 201 });
    }

    const { id, action, answer } = await req.json();
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return NextResponse.json({ error: "Invalid interview" }, { status: 400 });
    const result = await pool.query("SELECT job_title, job_description, transcript, report, revision FROM student_practice_interviews WHERE id = $1 AND user_id = $2", [id, userId]);
    if (!result.rows.length) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    const row = result.rows[0];
    if (row.report) return NextResponse.json({ error: "This practice interview is already complete" }, { status: 409 });
    const transcript = row.transcript as Entry[];
    if (action === "answer") {
      if (typeof answer !== "string" || !answer.trim() || answer.length > 4000 || transcript.length >= 40) return NextResponse.json({ error: "Enter an answer of up to 4,000 characters" }, { status: 400 });
      const next: Entry[] = [...transcript, { role: "user", content: answer.trim() }];
      const reply = await callStudentPracticeAI([{ role: "system", content: studentQuestionPrompt }, { role: "user", content: `Job title: ${row.job_title}\nJob description:\n${row.job_description}` }, ...next]);
      if (!reply.trim()) throw new Error("AI returned an empty reply");
      next.push({ role: "assistant", content: reply });
      const updated = await pool.query("UPDATE student_practice_interviews SET transcript = $1, revision = revision + 1 WHERE id = $2 AND user_id = $3 AND revision = $4 AND report IS NULL RETURNING id", [JSON.stringify(next), id, userId, row.revision]);
      if (!updated.rowCount) return NextResponse.json({ error: "Interview changed. Refresh and try again." }, { status: 409 });
      return NextResponse.json({ transcript: next });
    }
    if (action === "finish") {
      if (!transcript.some((entry) => entry.role === "user")) return NextResponse.json({ error: "Answer at least one question before requesting feedback" }, { status: 400 });
      const raw = await callStudentPracticeAI([{ role: "system", content: "You are a supportive interview coach. Evaluate only the supplied answers; never invent facts or quotes. Give practical, specific suggestions, explain uncertainty and avoid hiring decisions. Return valid JSON only: {\"score\": number from 1 to 5, \"summary\": string, \"strengths\": [strings], \"improvements\": [strings], \"nextSteps\": [strings]}." }, { role: "user", content: `Job: ${row.job_title}\nJob description: ${row.job_description}\nPractice transcript: ${JSON.stringify(transcript)}` }], true);
      const parsed = parseScorecardJSON(raw);
      if (!Number.isFinite(Number(parsed.score)) || Number(parsed.score) < 1 || Number(parsed.score) > 5 || typeof parsed.summary !== "string" || ![parsed.strengths, parsed.improvements, parsed.nextSteps].every(Array.isArray)) throw new Error("AI feedback was not in the expected format");
      const report = { score: Number(parsed.score), summary: parsed.summary, strengths: parsed.strengths.filter((x: unknown) => typeof x === "string"), improvements: parsed.improvements.filter((x: unknown) => typeof x === "string"), nextSteps: parsed.nextSteps.filter((x: unknown) => typeof x === "string") };
      const updated = await pool.query("UPDATE student_practice_interviews SET report = $1, completed_at = NOW(), revision = revision + 1 WHERE id = $2 AND user_id = $3 AND revision = $4 AND report IS NULL RETURNING id", [JSON.stringify(report), id, userId, row.revision]);
      if (!updated.rowCount) return NextResponse.json({ error: "Interview changed. Refresh and try again." }, { status: 409 });
      return NextResponse.json({ report });
    }
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error) {
    console.error("Student practice failed:", error);
    return NextResponse.json({ error: "Unable to process the practice interview. Please try again." }, { status: 500 });
  }
}
