import assert from "node:assert/strict";
import test from "node:test";
import {
	FREE_TIER_MODEL_ID,
	buildFreeTierBaseUrl,
	freeTierDisplayName,
	freeTierInstallId,
	isFreeTierBaseUrl,
	isFreeTierCustomProvider,
} from "../src/server/free-tier.ts";

const SUPABASE = "https://example.supabase.co";
const INSTALL_ID = "0123456789abcdef0123456789abcdef";

test("free-tier proxy URL carries a random install id and no secret", () => {
	const base = buildFreeTierBaseUrl(`${SUPABASE}/`, INSTALL_ID);
	assert.equal(base, `${SUPABASE}/functions/v1/free-llm/v1/dev/${INSTALL_ID}`);
	assert.equal(freeTierInstallId(base), INSTALL_ID);
	assert.equal(isFreeTierBaseUrl(base), true);
	assert.equal(isFreeTierBaseUrl("https://api.deepseek.com"), false);
});

test("free-tier install id rejects short, nested and query-bearing URLs", () => {
	assert.equal(freeTierInstallId(`${SUPABASE}/functions/v1/free-llm/v1/dev/short`), undefined);
	assert.equal(freeTierInstallId(`${SUPABASE}/functions/v1/free-llm/v1/dev/${INSTALL_ID}/extra`), undefined);
	assert.equal(freeTierInstallId(`${SUPABASE}/functions/v1/free-llm/v1/dev/${INSTALL_ID}?x=1`), undefined);
	assert.equal(freeTierInstallId(undefined), undefined);
});

test("only a keyless custom provider bound to the proxy counts as free tier", () => {
	const baseUrl = buildFreeTierBaseUrl(SUPABASE, INSTALL_ID);
	assert.equal(isFreeTierCustomProvider({ baseUrl, authMode: "keyless", credentialBindingId: INSTALL_ID }), true);
	assert.equal(isFreeTierCustomProvider({ baseUrl, authMode: "apiKey", credentialBindingId: INSTALL_ID }), false);
	assert.equal(isFreeTierCustomProvider({ baseUrl, authMode: "keyless" }), false);
	assert.equal(isFreeTierCustomProvider(undefined), false);
});

test("free-tier model label is localized while the wire id stays fixed", () => {
	assert.equal(FREE_TIER_MODEL_ID, "glm-4.5-flash");
	assert.match(freeTierDisplayName("zh-CN"), /免费体验/);
	assert.match(freeTierDisplayName("en"), /Free trial/);
});
