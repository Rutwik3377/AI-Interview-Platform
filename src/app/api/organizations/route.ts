import { NextResponse } from "next/server";
import { pool } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  // Registration is public, so expose only the fields needed for its selector.
  const { rows } = await pool.query("SELECT id, name FROM organizations WHERE organization_type = 'hiring' ORDER BY name ASC");
  return NextResponse.json(rows);
}
