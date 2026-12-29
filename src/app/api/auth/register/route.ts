import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { v4 as uuidv4 } from "uuid";
import { pool } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";

export async function POST(req: Request) {
  try {
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (!rateLimit(`register:${ip}`, 10, 60000)) return NextResponse.json({ error: "Too many registration attempts. Please try again later." }, { status: 429 });
    const { email, password, name, orgId, accountType = "hiring" } = await req.json();

    if (!email || !password || !name) {
      return NextResponse.json({ error: "Email, password, and name are required" }, { status: 400 });
    }

    if (!["hiring", "student"].includes(accountType)) {
      return NextResponse.json({ error: "Invalid account type" }, { status: 400 });
    }

    if (accountType === "hiring" && !orgId) {
      return NextResponse.json({ error: "Please select an organization" }, { status: 400 });
    }

    if (password.length < 8) {
      return NextResponse.json({ error: "Password must be at least 8 characters" }, { status: 400 });
    }

    // Validate that the selected organization exists
    if (accountType === "hiring") {
      const orgCheck = await pool.query("SELECT id FROM organizations WHERE id = $1 AND organization_type = 'hiring'", [orgId]);
      if (orgCheck.rows.length === 0) {
        return NextResponse.json({ error: "Selected organization does not exist" }, { status: 400 });
      }
    }

    const existing = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
    if (existing.rows.length > 0) {
      return NextResponse.json({ error: "Email already registered" }, { status: 409 });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const userId = uuidv4();

    // New users join existing org as inactive members — admin must activate
    const role = accountType === "student" ? "student" : "member";
    const isActive = accountType === "student";
    let workspaceId = orgId;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (accountType === "student") {
        workspaceId = uuidv4();
        await client.query("INSERT INTO organizations (id, name, slug, organization_type) VALUES ($1, $2, $3, 'student')", [workspaceId, "Personal practice workspace", `student-${workspaceId}`]);
      }
      await client.query(
        "INSERT INTO users (id, email, password_hash, name, org_id, role, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [userId, email, passwordHash, name, workspaceId, role, isActive]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return NextResponse.json({
      id: userId,
      email,
      name,
      orgId: workspaceId,
      role,
      isActive,
      message: isActive ? "Account created. You can sign in now." : "Account created. An admin must activate your account before you can log in.",
    });
  } catch (err: any) {
    console.error("Registration error:", err);
    if (err.code === "23505") {
      if (err.detail?.includes("email")) {
        return NextResponse.json({ error: "This email is already registered" }, { status: 409 });
      }
      return NextResponse.json({ error: "Account already exists" }, { status: 409 });
    }
    return NextResponse.json({ error: "Registration failed. Please try again." }, { status: 500 });
  }
}
