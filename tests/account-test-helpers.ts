/** Shared test helper: a syntactically valid Supabase anon/service JWT (no secret). */
export function buildMockAnonJwt(role: "anon" | "service_role" = "anon"): string {
	const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ role, iss: "supabase" })}.test-signature`;
}
